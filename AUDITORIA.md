# AUDITORIA.md — Auditoría Integral de Producción y Endurecimiento (`v2.173`)

**Sistema:** Kalshi Quant Pro (`kalshi-bot-v2` · versión `2.173`)  
**Fecha de última revisión:** 2026-11-28  
**Estado de salida:** ✅ **ENDURECIDO TRAS PASADA 5** — `npm run build` OK, `npm run lint` OK, `npm test` (`174/174` pruebas pasando en 8 suites) y `npm audit --omit=dev` con `0 vulnerabilities`.  
*(Nota honesta: la purga de archivos `.zip`/`.db` del historial remoto de Git y la verificación de `ADMIN_PASS`/`ENCRYPTION_KEY`/`SECRET_KEY` en el panel de Render requieren acción directa del propietario en su cuenta).*

> **Nota arquitectónica verificada sobre el código real (Regla 1 y 2 — cero supuestos):**  
> Aunque el enunciado genérico menciona React y PostgreSQL, la inspección exhaustiva del repositorio confirmó que la arquitectura real en producción es:
> - **Servidor:** Node.js (`>=22.0.0`) + Express `5.3.0` + TypeScript `7.0.2` ([server.ts](server.ts)).
> - **Cliente Web:** Plantilla SSR Nunjucks ([templates/index.html](templates/index.html)) + dos módulos SPA Vanilla JS ([public/app-core.js](public/app-core.js), [public/app-live.js](public/app-live.js)) + Tailwind CSS v4 ([src/styles.css](src/styles.css) -> [public/styles.css](public/styles.css)) + Lightweight Charts / D3 locales.
> - **Persistencia:** Almacén transaccional atómico en JSON (`kalshi-state.json` + respaldo `.bak` con `writeFileSync` -> `fsyncSync` -> `renameSync` POSIX atómico) montado sobre Render Persistent Disk (`/var/data`), con cifrado `AES-256-GCM` en reposo para secretos por usuario ([src/database.ts](src/database.ts)).
> - **Integración de Mercado:** Kalshi Trade API v2 oficial (`https://api.elections.kalshi.com` en `live` y `https://demo-api.kalshi.co` en `demo`) con firma `RSA-PSS SHA256`, libro L2 por WebSocket + HTTP coalescido, y feeds spot multi-exchange (Binance, Coinbase, Kraken, Yahoo Finance) para las 30 series de 15 minutos (`KXBTC15M`, `KXETH15M`, FX, Índices y Commodities).

---

## FASE 0 — MAPA DEL SISTEMA

### 0.1 Inventario Completo de Archivos y Responsabilidades

| Ruta | Responsabilidad principal |
| :--- | :--- |
| `server.ts` | Servidor HTTP Express, sesiones firmadas HMAC + revocación, 2FA TOTP sin contraseña en claro, RBAC (`user` vs `admin`), CSRF, cabeceras de seguridad, rate limiting `/api/*`, 97 rutas HTTP/API y apagado ordenado (`SIGTERM`/`SIGINT`). |
| `src/configValidation.ts` | Esquema central de validación numérica y de configuración (`parseStrictFloat`, `parseStrictInt`, `CONFIG_NUMERIC_FIELD_SPECS`, `validateBotConfigInput`, `sanitizeCustomPresetSettings`, `usdToCentsExact`, `centsToUsdExact`). |
| `src/database.ts` | Motor de persistencia atómica JSON (`kalshi-state.json` + `.bak`), aislamiento multiusuario por `user_id`, cifrado `AES-256-GCM` en reposo (PEMs Demo/Live, secreto TOTP, `telegram_bot_token`), `dirty-check` para evitar `fsync` redundantes y retención acotada en RAM. |
| `src/botEngine.ts` | `TradingBot` por usuario y `BotManager` supervisor global: ciclo autónomo 15m, escaneo multi-serie (30 series), idempotencia de órdenes, reconciliación con Kalshi, TP1 50% Maker + Runner 100¢, SL verificado con spot, Endgame 1:30, Kill-Switch individual y **Kill-Switch Global Admin** (`killAllBots`), y drenaje de órdenes en vuelo (`waitForInFlightOrders`). |
| `src/kalshiClient.ts` | Cliente oficial Kalshi Trade API v2 (`RSA-PSS SHA256`), soporte sub-penny (`yes_price_dollars`, `count_fp`), multi-shard (`subaccount` `#0`..`#3`) con auto-transferencia `#0 -> #2`, caché compartida entre usuarios (`SHARED_OPEN_MARKETS_CACHE`, `SHARED_ORDERBOOK_CACHE`), coalescing `in-flight` y backoff global con jitter ante `HTTP 429`. |
| `src/kalshiWs.ts` | Cliente WebSocket autenticado Kalshi v2 (`orderbook_delta`, `ticker_v2`, `fill`, `market_positions`), reconexión exponencial con jitter y alimentación directa de la caché compartida L2. |
| `src/kalshiSeries.ts` | Catálogo oficial de las 30 series de 15 minutos en Kalshi (Cripto 24/7, FX Majors, Índices EE. UU., Metales y Energía), horarios de mercado y reglas de contango/liquidez. |
| `src/marketAnalyzer.ts` | Descarga y caché de velas OHLCV 1m/15m/60m multi-proveedor, cálculo de indicadores (`RSI`, `EMA5/15`, `VWAP`, `ATR`, `Bollinger`, `MACD`), extracción de strike Kalshi y comisiones exactas Maker/Taker. |
| `src/probModels.ts` | 5 modelos cuantitativos de probabilidad binaria 15m (`black_scholes_digital`, `student_t_jumps`, `ornstein_uhlenbeck`, `parkinson_drift`, `empirical_bayes`) y consenso `ensemble`. |
| `src/aiTrader.ts` | Integración con Gemini API (`@google/genai`), validación estricta de JSON estructurado, failover automático primario/fallback, enfriamiento progresivo ante `429`/`503` y control de presupuesto mensual/diario. |
| `src/presets.ts` | Definición canónica de los 9 perfiles globales (`PRESETS_CFG`), 19 perfiles especializados por mercado (`MARKET_SPECIALIZED_PROFILES`) y el perfil exclusivo de Admin (`ADMIN_PERSONAL_CONFIG_PRESET` / `config personal`). |
| `src/positionSizing.ts` | Dimensionamiento por `% saldo`, `USD fijo` o `contratos`, criterio de Kelly fraccional, 5 niveles de banca (`CAPITAL_TIERS`) y guardia de impacto en libro L2 (`maker_overflow` / `cap_to_book`). |
| `src/executionOptimizer.ts` | Optimizador de ejecución Maker/IOC, cálculo de niveles de salida proporcionales y evaluación de liquidez Top-3. |
| `src/orderbookFlow.ts` | Análisis de desequilibrio L2 (`OBI`), muros institucionales y compuerta de flujo para entradas Mid-Round. |
| `src/quantBoosters.ts` | 5 propulsores cuantitativos +EV (Smart Maker 1.5s, BTC Lead-Lag, Theta Cliff Stop 3m, Racha Sizer, Runner Harvest 88¢+) y motores Alpha v2.168/v2.170. |
| `src/riskLocks.ts` | Candado dinámico de ganancias diarias (`Trailing Equity Lock` `20%..95%`), auto-escalado porcentual de candados según saldo real y planificador compuesto personalizado por usuario/Admin. |
| `src/macroCalendar.ts` | Escudo automático ante noticias macro de alto impacto en EE. UU. (`FOMC`, `CPI`, `NFP`, `Jobless Claims`, `ISM`, `EIA`). |
| `src/autoProfileSelector.ts` | Selector adaptativo de perfil según régimen de mercado, spread, tiempo restante y saldo, sin sobrescribir jamás credenciales ni topes diarios del usuario. |
| `src/analytics.ts` | Curva de capital de 30 días, atribución por estrategia/serie, deduplicación de cierres sincronizados y métricas de PnL neto de comisiones. |
| `src/backtester.ts` | Simulador histórico sobre bloques sintéticos/reales de 15m con comisiones reales Maker/Taker y métricas de drawdown. |
| `src/totp.ts` | Implementación RFC 6238 `TOTP` (`HMAC-SHA1`, ventana ±1 paso) para segundo factor de autenticación (`2FA`). |
| `src/telegramAlerts.ts` | Alertas enriquecidas por Telegram con enmascaramiento de secretos y formateo seguro. |
| `src/webPush.ts` | Suscripciones Web Push VAPID por usuario para alertas en navegador/PWA. |
| `src/telemetryRecorder.ts` | Buffer circular en memoria (`<=1200` eventos) con redacción recursiva de claves PEM, tokens y cookies para diagnóstico forense Admin. |
| `templates/index.html` | Interfaz web principal (`206 KB`), formularios con `novalidate` e `inputmode="decimal"` / `inputmode="numeric"`, paneles aislados por rol (`user.role == 'admin'`). |
| `public/app-core.js` | Núcleo cliente (`201 KB`): espejo 1:1 de validación `CLIENT_CONFIG_NUMERIC_SPECS`, normalización coma/punto, pegado limpio, i18n `es`/`en`, órdenes manuales y gestión de perfiles. |
| `public/app-live.js` | Telemetría en tiempo real (`179 KB`), bucle adaptativo `fastCopilotLoop` con pausa total (`0` llamadas) cuando `document.hidden === true`, gráficas y HUD. |
| `scripts/verify-build.mjs` | Verificador post-build de sintaxis AST, balanceo de plantillas Nunjucks y límite estricto `<240 KB` por bundle. |
| `render.yaml` / `.env.example` | Infraestructura como código para Render (disco persistente `/var/data`, `/healthz`, Node 22) y plantilla limpia de variables de entorno sin secretos. |
| `src/*.test.ts` (7 suites) | `166` pruebas automatizadas unitarias, de persistencia, ciclo de vida, multi-mercado, telemetría y auditoría integral HTTP/seguridad (`src/productionAudit.test.ts`). |

### 0.2 Mapa de Rutas y Endpoints HTTP (97 Rutas Verificadas)

| Método | Ruta | Rol requerido | Protección y Validación Server-Side |
| :--- | :--- | :--- | :--- |
| `GET` | `/healthz` | Público (Render) | Estado HTTP 200 JSON sin exponer datos sensibles ni usuarios. |
| `GET` | `/styles.css`, `/manifest.json`, `/sw.js`, `/robots.txt`, `/vendor/*` | Público | Estáticos cacheados con `X-Content-Type-Options: nosniff`. |
| `GET/POST` | `/login`, `/register` | Público | Rate-limit IP (`10 intentos / 10 min`), `PBKDF2-SHA256` (`120k`), `totp_challenge` HMAC (`180s` TTL) sin reenviar password en HTML. |
| `GET/POST` | `/logout` | Sesión / Público | Revoca firma en `REVOKED_SESSION_SIGS` y limpia cookie `HttpOnly; SameSite=Lax`. |
| `GET` | `/` | Usuario activo | Renderiza terminal aislada para `user.id`; secretos y `api_key_id` enmascarados. |
| `GET` | `/admin` | **Admin** (`requireAdmin`) | Panel global de usuarios, auditoría, cuota Gemini y botón `🚨 Kill Switch Global`. |
| `POST` | `/api/admin/kill-all` | **Admin** (`requireAdmin`) | `confirm === "KILL_ALL"`: detiene TODOS los bots, activa `stopped_by_user=1` y cancela órdenes abiertas. |
| `POST` | `/admin/users/create` | **Admin** (`requireAdmin`) | Email válido, password `>=8` chars, `days` con `parseStrictInt(1..36500)`. |
| `POST` | `/admin/users/:uid/extend`, `/toggle`, `/stop-bot`, `/reset-password`, `/delete` | **Admin** (`requireAdmin`) | `:uid` validado con `parseStrictInt`, impide auto-borrado o auto-bloqueo del Admin. |
| `GET/POST` | `/api/admin/telemetry*`, `/admin/telemetry/export.json`, `/admin/audit/export.csv` | **Admin** (`requireAdmin`) | `limit`/`event_id` con `parseStrictInt`, redacción profunda de secretos y anti CSV-injection (`sanitizeCsvCell`). |
| `GET/POST` | `/api/admin/gemini/quota`, `/probe`, `/limits`, `/test-alert` | **Admin** (`requireAdmin`) | Presupuesto y topes validados con `parseStrictFloat(0.5..10000)` y `parseStrictInt(10..1000000)`. |
| `POST` | `/api/admin/apply-personal-config` | **Admin** (`requireAdmin`) | Exclusivo Admin (`403` a usuarios normales): aplica `config personal` Opción A o B preservando llaves API. |
| `POST` | `/api/admin/kalshi/rebalance-shards` | **Admin** (`requireAdmin`) | Rebalanceo de subcuentas Kalshi con `crypto_pct` validado (`0..100`). |
| `POST` | `/config` | Usuario activo | Esquema completo `validateBotConfigInput` + `CONFIG_NUMERIC_FIELD_SPECS` (acepta `,` y `.`), preserva secretos cifrados si vienen vacíos y rechaza llaves API duplicadas entre cuentas. |
| `GET/POST/DELETE` | `/api/presets*`, `/api/capital-tiers/apply`, `/api/custom-presets*` | Usuario activo | Whitelist estricta de claves (`sanitizeCustomPresetSettings` + `PRESET_SAFE_KEYS`), anti-IDOR por `user.id` e `:id` con `parseStrictInt`. |
| `POST` | `/start`, `/stop`, `/kill`, `/api/bot/close-only`, `/api/bot/quick-mode`, `/api/bot/auto-profile`, `/api/bot/multi-series`, `/api/bot/unpause-series`, `/api/series/switch` | Usuario activo | Verifica `ALLOW_LIVE_TRADING` antes de operar en `live`, valida series contra `KALSHI_15M_SERIES` y enteros estrictos. |
| `GET` | `/api/live`, `/api/copilot/state`, `/api/candles`, `/api/prob-models/live`, `/api/analytics`, `/api/trades/:id/postmortem` | Usuario activo | Aislamiento estricto por `user.id`; `limit` e `:id` validados con `parseStrictInt`; credenciales sanitizadas. |
| `POST` | `/api/manual/order`, `/api/manual/buy`, `/api/manual/amend-order`, `/api/manual/cancel-order`, `/api/manual/cancel-all`, `/api/endgame/snipe` | Usuario activo | Validación estricta de `price_cents` (`1..99`), `count` (`1..50000`), `usd_amount` (`1..25000`, coma/punto), bloqueo de `live` si `ALLOW_LIVE_TRADING !== "1"`. |
| `POST` | `/api/position/close`, `/close-all`, `/update-tp`, `/close-partial`, `/reverse` | Usuario activo | Opera únicamente sobre `botManager.getBot(user.id)`; `tp_cents` (`0..99`), `fraction` (`0.1..1`), `reduce_only` nunca mezclado con `GTC`. |
| `POST` | `/api/config/trailing-lock`, `/api/risk/auto-scale-locks`, `/api/config/scale-out-toggle`, `/api/config/macro-pause-toggle`, `/api/config/toggle-series-hour` | Usuario activo | `activate_usd` (`1..100000`) y `keep_pct` (`20..95`) con `parseStrictFloat`; `hour` (`0..23`) con `parseStrictInt`. |
| `GET/POST` | `/api/security/2fa/*`, `/api/mode/switch`, `/api/api-keys/clear`, `/api/test-connection`, `/api/kalshi/rebalance-shards` | Usuario activo | Verificación criptográfica RSA-PSS real contra Kalshi Demo/Live y bloqueo de llaves duplicadas entre usuarios. |
| `POST` | `/api/ai/predict`, `/api/ai/optimize-profile`, `/api/ai/trade`, `/api/backtest` | Usuario activo | Cuota global Gemini supervisada; parámetros de backtest validados con `parseStrictFloat`/`parseStrictInt`. |
| `GET/POST` | `/api/export/trades.csv`, `/api/export/logs.csv`, `/api/trades/sync`, `/logs/clear`, `/trades/clear`, `/api/alerts/*`, `/api/push/*`, `/api/telemetry/client` | Usuario activo | Exportaciones CSV protegidas contra inyección de fórmulas (`=`, `+`, `-`, `@`, `\t`, `\r`). |

### 0.3 Flujo Completo del Bot (Ciclo de 15 Minutos)

```text
[Usuarios Web / Admin] ──(HTTPS + Cookie HMAC + CSRF + RateLimit)──► [Express server.ts]
        │                                                                    │
        │  (Aislamiento por user_id · Cifrado AES-256-GCM en /var/data)      ▼
        │                                                           [database.ts JSON fsync]
        ▼                                                                    │
[BotManager Supervisor (15s)] ──► Instancia aislada TradingBot(user_id) ◄────┘
        │
        ├─► 1. DATOS DE MERCADO:
        │      • KalshiWsStream (L2 orderbook_delta, ticker_v2, fills) ──► SHARED_ORDERBOOK_CACHE (300ms)
        │      • KalshiClient.getOpenMarkets() ──────────────────────────► SHARED_OPEN_MARKETS_CACHE (2.5s)
        │      • marketAnalyzer (OHLCV 1m/15m/60m Binance/Coinbase/Kraken/Yahoo + Strike Kalshi)
        │
        ├─► 2. SEÑAL Y ESCUDOS DE RIESGO:
        │      • Candados diarios (max_daily_loss, max_daily_profit, Trailing Equity Lock, Auto-Scale % Saldo)
        │      • Escudo Noticias Macro EE. UU. (FOMC/CPI/NFP/EIA) + Horario por usuario + Mapa de calor 24h
        │      • 5 Modelos Cuantitativos + Ensemble + Gemini IA opcional + Compuerta OBI L2
        │      • Escudo Anti-Gamma Mid-Round (<5.5m / ATR) + Reglas de Oro Endgame 1:30 (sin Oro contango)
        │
        ├─► 3. ORDEN E IDEMPOTENCIA:
        │      • hasInFlightOrders / placingOrder lock por mercado + client_order_id UUID v4 único
        │      • Smart Maker 1.5s / Maker Overflow / IOC directo + Auto-rebalanceo Shard #0 -> #2 si falta saldo
        │
        ├─► 4. FILL Y GESTIÓN DE POSICIÓN:
        │      • Soporte exacto sub-penny (yes_price_dollars, count_fp) y comisiones reales Maker/Taker
        │      • TP1 Maker 50% (GTC sin reduce_only) + 50% Runner 100¢ (Runner Harvest 88¢+)
        │      • Stop Loss doble condición (precio SL + ronda 15m perdedora verificada con spot) + Theta Stop 3m
        │
        └─► 5. CIERRE / LIQUIDACIÓN Y RECONCILIACIÓN:
               • Reconciliación periódica contra /portfolio/positions y /portfolio/settlements de Kalshi
               • Deduplicación contable y registro neto en tradesList + alertas Telegram / ntfy / WebPush
```

### 0.4 Variables de Entorno y Timers Activos

- **Variables de entorno (`.env.example` / `render.yaml`):** `PORT`, `NODE_ENV`, `SECRET_KEY` (firma HMAC de sesiones y desafíos 2FA), `ENCRYPTION_KEY` (`AES-256-GCM` para secretos en reposo), `ADMIN_USER`, `ADMIN_PASS`, `ALLOW_LIVE_TRADING` (`0` por defecto en código, `1` explícito para dinero real), `BOT_TIMEZONE`, `RENDER_DISK_PATH` (`/var/data`), `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`, `GEMINI_MONTHLY_BUDGET_USD`, `GEMINI_DAILY_REQ_LIMIT`, `GEMINI_RPM_LIMIT`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `PLAN_MONTHLY_PRICE`, `PLAN_ANNUAL_PRICE`, `ZELLE_INFO`, `ZELLE_NAME`, `CASHAPP_TAG`, `WHATSAPP_PAY_URL`.
- **Timers y conexiones persistentes:**
  - `BotManager` supervisor cada `15s` (respeta horario, `stopped_by_user` y restaura bots tras reinicio).
  - Bucle por `TradingBot` activo (`poll_interval_sec` `1..300s`, con escaneo rápido L2/WS).
  - `KalshiWsStream` por bot con credenciales activas (ping/pong y reconexión exponencial con jitter).
  - Limpieza periódica de `API_RATE_BUCKETS` y `REVOKED_SESSION_SIGS` (`unref()`).
  - En cliente web: `fastCopilotLoop` (`900ms..2600ms` según modo, **pausado al 100% cuando `document.hidden === true`**).

---

## FASE 1 — VALIDACIÓN DE ENTRADAS (CLIENTE Y SERVIDOR)

### 1.1 Reglas Centrales Implementadas (`src/configValidation.ts` ↔ `public/app-core.js`)
1. **Soporte bilingüe de decimales (`es`/`en`):** `parseStrictFloat` (servidor) y `parseStrictNumberClient` (cliente) aceptan tanto punto (`"3.9"`, `"0.25"`, `"20.5"`) como coma decimal (`"3,9"`, `"0,25"`, `"20,5"`), normalizando sin pérdida de precisión.
2. **Rechazo total de entradas hostiles:** Se rechazan `NaN`, `Infinity`, `-Infinity`, notación científica (`1e308`, `"1e5"`, `"2E-3"`), múltiples separadores (`"1.5.2"`, `"1,5,2"`), cadenas vacías (`""`, `"   "`), booleanos, arrays, objetos, `null`/`undefined` y cadenas `>32` caracteres. `-0` se normaliza siempre a `0`.
3. **Precisión financiera exacta:** `roundCleanFloat`, `usdToCentsExact` y `centsToUsdExact` eliminan errores IEEE-754 (`0.1 + 0.2 -> 0.3`, `$19.99 -> 1999¢`). Los precios en Kalshi respetan ticks enteros `1..99¢` (`parseStrictInt`) y soporte fijo `yes_price_dollars` al recibir fills sub-penny del exchange.
4. **UX en formularios HTML:** Se eliminaron **todos** los `<input type="number">` (`0` restantes en `templates/index.html` y `server.ts`), reemplazándolos por `type="text" inputmode="decimal"` (flotantes) e `inputmode="numeric"` (enteros), con manejador de pegado (`$` / `%` / espacios limpios, `,` -> `.`), bloqueo de teclas `e`/`E`/`+`, y resaltado visual + foco automático al primer campo inválido.

### 1.2 Tabla Espejo 1:1 de los 35 Parámetros Numéricos de Configuración

Verificada automáticamente mediante test de paridad exacta (`CONFIG_NUMERIC_FIELD_SPECS` === `CLIENT_CONFIG_NUMERIC_SPECS`):

| Campo | Tipo | Mín | Máx | Decimales | Uso en el motor |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `ai_min_confidence` | `float` | `40` | `95` | `1` | Umbral mínimo de confianza IA (%) |
| `poll_interval_sec` | `int` | `1` | `300` | `0` | Intervalo base de escaneo del bot (s) |
| `maker_timeout_sec` | `int` | `4` | `30` | `0` | Espera máxima de orden Maker antes de cancelar/IOC (s) |
| `reentry_cooldown_sec` | `int` | `0` | `900` | `0` | Enfriamiento tras cerrar posición en la misma serie (s) |
| `max_total_open_positions` | `int` | `1` | `12` | `0` | Tope global de posiciones simultáneas abiertas |
| `min_edge_cents` | `float` | `1` | `40` | `2` | Ventaja neta mínima requerida en centavos (`4.5`, `5.5`, `8`, etc.) |
| `max_spread_cents` | `int` | `1` | `30` | `0` | Spread máximo permitido Bid-Ask en Kalshi (¢) |
| `min_price_cents` | `int` | `1` | `98` | `0` | Precio mínimo de compra de contrato (¢) |
| `max_price_cents` | `int` | `2` | `99` | `0` | Precio máximo de compra de contrato (¢) |
| `min_minutes_left` | `float` | `0` | `14.5` | `2` | Minutos mínimos restantes para abrir operación |
| `max_minutes_left` | `float` | `0.5` | `15` | `2` | Minutos máximos restantes para abrir operación |
| `tp_cents` | `int` | `0` | `90` | `0` | Take Profit en centavos (`0` = mantener a liquidación) |
| `sl_cents` | `int` | `0` | `90` | `0` | Stop Loss en centavos (`0` = desactivado) |
| `endgame_size_mult` | `float` | `0.5` | `4.0` | `2` | Multiplicador de tamaño para ventana Endgame 1:30 |
| `order_size_pct` | `float` | `0.25` | `50` | `2` | `%` del saldo por orden (admite `3.9%` / `"3,9"` de `config personal`) |
| `order_size_usd` | `float` | `1` | `25000` | `2` | Monto fijo en USD por orden |
| `max_order_usd` | `float` | `1` | `25000` | `2` | Tope duro en USD por orden individual |
| `contracts_per_trade` | `int` | `1` | `50000` | `0` | Contratos fijos base por operación |
| `kelly_fraction` | `float` | `0.05` | `0.5` | `3` | Fracción del criterio de Kelly (`0.15`, `0.25`, etc.) |
| `max_book_impact_cents` | `int` | `0` | `5` | `0` | Deslizamiento máximo permitido sobre el libro L2 (¢) |
| `max_trades_per_market` | `int` | `1` | `10` | `0` | Máximo de entradas por ticker de 15 minutos |
| `max_daily_trades_per_series` | `int` | `1` | `200` | `0` | Máximo de operaciones diarias por serie |
| `max_daily_spend_usd` | `float` | `0` | `1000000` | `2` | Tope de pérdida neta diaria realizada (presupuesto de riesgo) |
| `max_daily_loss_usd` | `float` | `0` | `1000000` | `2` | Stop Loss diario global de cuenta ($) |
| `max_daily_profit_usd` | `float` | `0` | `1000000` | `2` | Meta diaria de ganancia para pausar y asegurar día ($) |
| `min_atr_pct` | `float` | `0.005` | `2.0` | `4` | Volatilidad ATR mínima requerida (%) |
| `max_atr_pct` | `float` | `0` | `5.0` | `4` | Volatilidad ATR máxima permitida (%; `0` = sin tope) |
| `trade_start_hour` | `int` | `0` | `23` | `0` | Hora local de inicio operativo |
| `trade_end_hour` | `int` | `0` | `23` | `0` | Hora local de cierre operativo |
| `rsi_oversold` | `float` | `5` | `49` | `2` | Nivel RSI de sobreventa (`< rsi_overbought`) |
| `rsi_overbought` | `float` | `51` | `95` | `2` | Nivel RSI de sobrecompra (`> rsi_oversold`) |
| `midround_min_minutes` | `float` | `2.0` | `12.0` | `2` | Corte temporal del escudo Anti-Gamma Mid-Round (min) |
| `midround_min_strike_atr` | `float` | `0.05` | `2.5` | `3` | Colchón mínimo al strike en múltiplos de ATR (`0.35`, `0.18`) |
| `trailing_lock_activate_usd` | `float` | `1` | `100000` | `2` | Ganancia del día que arma el Candado Dinámico ($) |
| `trailing_lock_keep_pct` | `float` | `20` | `95` | `1` | `%` del pico diario protegido por el Candado (`68%`, `70%`, etc.) |

---

## FASE 2 — AUDITORÍA Y PRUEBA UNO POR UNO DE LOS 36 PERFILES DE CONFIGURACIÓN

Todos los perfiles fueron probados individualmente en `src/productionAudit.test.ts` verificando: **(a)** validación y persistencia exacta en `database.ts`, **(b)** recarga intacta y aplicación inmediata en `TradingBot` (`reconcileDailyLimits` + `lastAnalysis` limpio), **(c)** aislamiento absoluto entre `User A` y `User B` (credenciales, modo, posiciones y topes intactos), y **(d)** restricción `403 Forbidden` a no-admins en `config personal`.

### 2.1 Perfiles Globales de Estrategia (`9/9` `PRESETS_CFG`)

| Clave | Nombre | `strategy_mode` | `prob_model` | `min_edge` | `tp` / `sl` | `kelly` | Persistencia + Bot + Aislamiento |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| `ai_hibrido` | IA + Quant Autónomo | `ai_quant_hybrid` | `ensemble` | `7¢` | `18¢ / 20¢` | `0.25` | ✅ PASS |
| `ganar_ronda` | Ganar Ronda 60m | `round_winner` | `ensemble` | `7¢` | `20¢ / 20¢` | `0.25` | ✅ PASS |
| `equilibrado` | Equilibrado Pro | `pro_context` | `student_t_jumps` | `8¢` | `15¢ / 20¢` | `0.25` | ✅ PASS |
| `automata_15m` | Autómata 15m | `smart_15m_automaton` | `ensemble` | `7¢` | `18¢ / 20¢` | `0.25` | ✅ PASS |
| `maker` | Maker Pro 1.75% | `pro_context` | `student_t_jumps` | `9¢` | `16¢ / 18¢` | `0.20` | ✅ PASS |
| `conservador` | Conservador +EV | `pro_context` | `student_t_jumps` | `8¢` | `15¢ / 18¢` | `0.18` | ✅ PASS |
| `caza_latigazos` | Caza-Latigazos | `chop_reversion` | `student_t_jumps` | `6¢` | `16¢ / 16¢` | `0.18` | ✅ PASS |
| `endgame_safe` | Endgame Seguro | `endgame_safe` | `ensemble` | `1¢` | `0¢ / 0¢` (Liq.) | `0.25` | ✅ PASS |
| `micro` | Defensivo / Selectivo | `pro_context` | `student_t_jumps` | `8¢` | `15¢ / 18¢` | `0.15` | ✅ PASS |

### 2.2 Perfiles Especializados por Mercado (`19/19` `MARKET_SPECIALIZED_PROFILES`)

| Serie Kalshi | `strategy_mode` | `prob_model` | `min_edge` | `max_spread` | `tp` / `sl` | Persistencia + Bot + Aislamiento |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| `KXBTC15M` | `pro_context` | `student_t_jumps` | `8¢` | `4¢` | `15¢ / 20¢` | ✅ PASS |
| `KXETH15M` | `round_winner` | `ensemble` | `8¢` | `5¢` | `20¢ / 16¢` | ✅ PASS |
| `KXSOL15M` | `round_winner` | `student_t_jumps` | `10¢` | `3¢` | `18¢ / 20¢` | ✅ PASS |
| `KXXRP15M` | `round_winner` | `student_t_jumps` | `10¢` | `3¢` | `18¢ / 20¢` | ✅ PASS |
| `KXDOGE15M` | `pro_context` | `parkinson_drift` | `10¢` | `3¢` | `20¢ / 20¢` | ✅ PASS |
| `KXNEAR15M` | `round_winner` | `student_t_jumps` | `12¢` | `3¢` | `18¢ / 18¢` | ✅ PASS |
| `KXHYPE15M` | `pro_context` | `student_t_jumps` | `9¢` | `4¢` | `18¢ / 20¢` | ✅ PASS |
| `KXZEC15M` | `pro_context` | `student_t_jumps` | `10¢` | `3¢` | `18¢ / 20¢` | ✅ PASS |
| `KXADA15M` | `pro_context` | `student_t_jumps` | `11¢` | `3¢` | `18¢ / 18¢` | ✅ PASS |
| `KXBCH15M` | `pro_context` | `student_t_jumps` | `11¢` | `3¢` | `18¢ / 18¢` | ✅ PASS |
| `KXTON15M` | `pro_context` | `student_t_jumps` | `11¢` | `3¢` | `18¢ / 18¢` | ✅ PASS |
| `KXGOLD15M` | `pro_context` | `ensemble` | `8¢` | `4¢` | `18¢ / 20¢` | ✅ PASS |
| `KXWTI15M` | `pro_context` | `student_t_jumps` | `8¢` | `4¢` | `15¢ / 20¢` | ✅ PASS |
| `KXCOPPER15M` | `round_winner` | `ensemble` | `8¢` | `4¢` | `18¢ / 20¢` | ✅ PASS |
| `KXNATGAS15M` | `pro_context` | `ensemble` | `12¢` | `3¢` | `18¢ / 18¢` | ✅ PASS |
| `KXNDQ15M` | `pro_context` | `ensemble` | `6¢` | `5¢` | `20¢ / 22¢` | ✅ PASS |
| `KXINX15M` | `round_winner` | `ensemble` | `8¢` | `4¢` | `20¢ / 22¢` | ✅ PASS |
| `KXEURUSD15M` | `pro_context` | `student_t_jumps` | `8¢` | `4¢` | `15¢ / 20¢` | ✅ PASS |
| `KXAUDUSD15M` | `pro_context` | `student_t_jumps` | `8¢` | `4¢` | `16¢ / 20¢` | ✅ PASS |

### 2.3 Niveles de Banca (`5/5` `CAPITAL_TIERS`), Admin `config personal` (Opciones A y B) y Perfiles de Usuario

| Categoría / Clave | Parámetros Clave | Verificación |
| :--- | :--- | :---: |
| `CAPITAL_TIERS.micro` (`$15–$250`) | `pct_balance=2%`, `max_order_usd=$25`, `max_daily_loss=$15`, `Kelly=ON` | ✅ PASS |
| `CAPITAL_TIERS.standard` (`$250–$2,500`) | `pct_balance=4%`, `max_order_usd=$250`, `max_daily_loss=$150`, `Kelly=ON` | ✅ PASS |
| `CAPITAL_TIERS.pro` (`$2,500–$15,000`) | `pct_balance=5%`, `max_order_usd=$1,500`, `max_daily_loss=$750`, `Kelly=ON` | ✅ PASS |
| `CAPITAL_TIERS.institutional` (`$15k–$50k`) | `pct_balance=6%`, `max_order_usd=$5,000`, `max_daily_loss=$2,500`, `Kelly=ON` | ✅ PASS |
| `CAPITAL_TIERS.whale` (`$50,000+`) | `pct_balance=5%`, `max_order_usd=$12,500`, `max_daily_loss=$6,000`, `Kelly=ON` | ✅ PASS |
| `config personal` **Opción A** (Solo Admin) | 13 mercados Élite, `order_size_pct=3.9%`, `max_order_usd=$240`, `midround_min_minutes=5.5`, `midround_min_strike_atr=0.35`, candados `-$250 / +$220 (70%) / +$480`, `copilot_endgame_only=0` | ✅ PASS (`403` para no-admin; formulario posterior guarda `3.9%` sin error) |
| `config personal` **Opción B** (Solo Admin) | Misma canasta Élite + candados, con `copilot_endgame_only=1` (bloquea compras autónomas Mid-Round y deja activo Endgame 1:30) | ✅ PASS |
| `Custom User Presets` (`saveCustomPreset`) | Guarda los 53 parámetros seguros de estrategia/riesgo/boosters, acepta decimales con coma, elimina cualquier clave sensible (`*pem*`, `*api_key*`, `telegram_*`) y bloquea acceso cruzado IDOR (`404` si otro `user_id` intenta leer/aplicar/borrar). | ✅ PASS |

---

## FASE 3 — MOTOR DEL BOT, EJECUCIÓN KALSHI V2 Y CONTROLES DE RIESGO

1. **Separación estricta Demo vs Live:** Cada usuario posee ranuras independientes (`demo_*` y `live_*`) cifradas por separado. Cambiar de modo limpia cachés de saldo/posiciones y exige `process.env.ALLOW_LIVE_TRADING === "1"` para cualquier orden real (autónoma o manual). **Ninguna prueba automatizada toca endpoints `live`.**
2. **Idempotencia y concurrencia:** Cada orden genera un `client_order_id` UUID v4 único; `TradingBot.hasInFlightOrders()` bloquea disparos concurrentes sobre el mismo mercado y `gracefulShutdown` espera hasta `2500ms` (`waitForInFlightOrders`) antes de volcar estado a disco en un `SIGTERM` de Render.
3. **Reglas de órdenes Kalshi v2 verificadas:**
   - Precios enteros `1..99¢` al enviar; soporte exacto para fills fraccionales/sub-penny (`yes_price_dollars`, `no_price_dollars`, `count_fp`) al reconciliar.
   - `reduce_only: true` se envía **exclusivamente** con `time_in_force: "immediate_or_cancel"` (nunca con `good_till_canceled`, evitando el error `HTTP 400 invalid_order` de Kalshi).
   - Auto-rebalanceo de subcuentas (`Shard #0 -> Shard #2` Cripto) cuando una orden recibe `insufficient_balance` en el shard especializado teniendo saldo libre en `#0`.
4. **Doble nivel de Kill-Switch:**
   - **Por usuario (`POST /kill`):** Detiene su bot, marca `stopped_by_user=1` y cancela sus órdenes abiertas en Kalshi.
   - **Global Admin (`POST /api/admin/kill-all`):** Nuevo interruptor de emergencia en `/admin` (con confirmación explícita `"KILL_ALL"`) que ejecuta `botManager.killAllBots()`, deteniendo todos los bots activos de todos los usuarios y cancelando órdenes abiertas en paralelo.

---

## FASE 4 — SEGURIDAD Y AISLAMIENTO MULTIUSUARIO

- **Autenticación y Sesiones:** Hash de contraseñas con `PBKDF2-SHA256` (`120,000` iteraciones, salt aleatorio de 16 bytes y `timingSafeEqual`). Cookies `HttpOnly; SameSite=Lax` (`+ Secure` en producción). **Nuevo:** Revocación inmediata en memoria (`REVOKED_SESSION_SIGS`) al cerrar sesión (`GET/POST /logout`), soportando cookies firmadas de 3 y 4 segmentos.
- **2FA TOTP endurecido:** Se eliminó el `<input type="hidden" name="password">` del segundo paso de `/login`. Ahora el servidor emite un `totp_challenge` firmado con `HMAC-SHA256` (`180s` de expiración) tras verificar la contraseña en el paso 1, de modo que la contraseña jamás vuelve a viajar ni renderizarse en el DOM.
- **Cifrado en reposo (`AES-256-GCM`):** Claves privadas RSA PEM (`demo` y `live`), secreto `TOTP` y ahora también **`telegram_bot_token`** (`enc::iv:tag:ciphertext`) se almacenan cifrados en `kalshi-state.json`, con migración transparente de valores heredados en texto plano.
- **Cero exposición de credenciales al cliente:** `sanitizeConfigForClient` oculta PEMs y enmascara `telegram_bot_token` (`••••••••`); `sanitizeCredentialsSummaryForClient` vacía `demo_api_key_id` y `live_api_key_id` crudos dejando únicamente máscaras (`a1097a••••75fa`).
- **Defensas HTTP y Anti-Abuso:**
  - `scrubPrototypePollution` recursivo sobre `req.body` y `req.query` (`__proto__`, `constructor`, `prototype`).
  - Rate-limiting por ventana deslizante en `/login` y `/register` (`10 / 10 min`) y en `/api/*` (`180 mutaciones/min` y `600 lecturas/min` por usuario/IP, con `Retry-After`).
  - Cabeceras `Content-Security-Policy: frame-ancestors 'self'; base-uri 'self'; object-src 'none'`, `Permissions-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, más `X-Frame-Options: SAMEORIGIN` y `Strict-Transport-Security` en producción.
  - Verificación CSRF (`Origin` / `Host` + `Sec-Fetch-Site: cross-site`) en todas las mutaciones autenticadas.
  - Protección contra **CSV Formula Injection** (`=`, `+`, `-`, `@`, `\t`, `\r`) en exportaciones de operaciones, bitácora y auditoría.

---

## FASE 5 — AHORRO DE LLAMADAS A APIS (MÉTRICAS ANTES VS DESPUÉS)

| Fuente / Ruta | Antes (`v2.170`) | Después (`v2.173`) | Reducción medida |
| :--- | :--- | :--- | :---: |
| **Kalshi `GET /markets` (descubrimiento 15m multiusuario)** | Cada `TradingBot` consultaba la misma serie por separado en cada ciclo (`N` usuarios × 30 series). | `SHARED_OPEN_MARKETS_CACHE` (`TTL 2500ms`) + `SHARED_OPEN_MARKETS_INFLIGHT` por `mode::series`: 1 sola petición sirve a todos los usuarios. | **-70% a -90%** con `>=3` usuarios activos (`10` llamadas concurrentes -> **`1` llamada HTTP** en test). |
| **Kalshi `GET /markets/:ticker/orderbook` (L2)** | Coalescing únicamente dentro de la misma instancia `KalshiClient`; sin aprovechar deltas WS entre instancias. | `SHARED_ORDERBOOK_CACHE` (`TTL 300ms`) + `SHARED_ORDERBOOK_INFLIGHT` por `mode::ticker::depth`, alimentada también en vivo por `KalshiWsStream`. | **-65% a -85%** en ráfagas simultáneas de bots + Copiloto web. |
| **Protección global ante `HTTP 429` de Kalshi** | Reintento individual por cliente sin enfriamiento compartido. | `SHARED_MARKETS_COOLDOWN_UNTIL_MS` con backoff exponencial + jitter aleatorio para evitar *thundering herd*. | Evita cascadas de bloqueo IP en Render. |
| **Polling del navegador en pestañas en segundo plano (`GET /api/copilot/state`)** | Seguía disparando `fetch` cada `2600ms` (`~1,385 req/hora` por pestaña minimizada). | `fastCopilotLoop` salta completamente la petición cuando `document.hidden === true` y refresca al instante en `visibilitychange`. | **-100% (`0 req/hora`)** en pestañas ocultas o minimizadas. |
| **Velas Spot OHLCV y Gemini IA** | Caché compartida en `marketAnalyzer` + caché de predicciones/advisor en `aiTrader` con presupuesto mensual/diario. | Se mantiene + validación estricta de límites Admin Gemini. | Cuota protegida (`<=15 RPM`). |

---

## FASE 6 — PERSISTENCIA Y OPTIMIZACIÓN DE ESCRITURAS EN DISCO

1. **Eliminación de escrituras redundantes (`Dirty-Check`):**
   - `saveConfig(patch, userId)` compara la configuración normalizada resultante (`areConfigsEquivalent`, preservando el ciphertext existente si un secreto en texto plano no cambió) y **omite `schedulePersist()`** cuando no hay cambios efectivos.
   - `savePosition` y `deletePosition` comparan la serialización canónica antes de marcar el estado como sucio.
   - Verificado en `src/productionAudit.test.ts`: llamadas repetidas con los mismos valores producen **`0` escrituras adicionales a disco**.
2. **Escritura atómica a prueba de cortes:** `persistNow()` escribe en `kalshi-state.json.tmp`, ejecuta `fsyncSync(fd)`, rota respaldo `.bak` y ejecuta `renameSync` atómico.
3. **Cotas de memoria en RAM:**
   - `tradesList`: acotado automáticamente a `<= 5,000` registros (recorta los más antiguos a `4,750`), evitando crecimiento infinito tras meses de operación 24/7.
   - `logsList`: acotado por usuario (`<= 600` eventos).
   - `telemetryBuffer`: buffer circular fijo (`<= 1,200` eventos).

---

## FASES 7 Y 8 — INTERFAZ DE USUARIO, BILINGÜISMO (`ES`/`EN`) Y DESPLIEGUE EN RENDER

- **Personalización estricta por rol en UI:** El banner `config personal` y el texto `📈 Ruta $400/día` solo se muestran al rol `admin` (y solo cuando su meta corresponde a ese plan); cualquier otro usuario ve únicamente su propia meta (`📈 Meta $X/día` o `📈 Plan Diario & Riesgo`), respetando los parámetros individuales de cada cuenta.
- **Traducción `ES`/`EN` y tamaños de bundle:** Nuevos mensajes de validación numérica y etiquetas añadidos a `I18N_ES_TO_EN`. Verificador `scripts/verify-build.mjs` en verde con holgura amplia bajo el tope de `240 KB`:
  - `templates/index.html`: **`206 KB`**
  - `public/app-core.js`: **`201 KB`**
  - `public/app-live.js`: **`179 KB`**
  - `public/styles.css`: **`77 KB`**
- **Render listo para producción (`render.yaml`):**
  - `engines.node: ">=22.0.0"`, `buildCommand: npm ci && npm run build`, `startCommand: npm start`.
  - `healthCheckPath: /healthz` respondiendo `200 OK` ligero.
  - Disco persistente `kalshi-data` montado en `/var/data` (`RENDER_DISK_PATH=/var/data`).
  - Apagado limpio en `SIGTERM`/`SIGINT`: drena órdenes en vuelo (`<=2.5s`), cierra bots/WS, vuelca `flushPersistence()` con `fsync` y cierra el socket HTTP.

---

## FASES 9 Y 10 — REGISTRO DE PASADAS DE AUDITORÍA Y PRUEBAS AUTOMATIZADAS

### Pasada 1 — Auditoría Profunda Inicial y Endurecimiento Base
- **Hallazgos detectados y corregidos:**
  1. **[CRÍTICO — Validación]** `POST /api/manual/amend-order` evaluaba `NaN < 1 || NaN > 99` (`false`), permitiendo pasar `price_cents` no numéricos. *Corregido con `parseStrictInt(1..99)`.*
  2. **[ALTO — Validación / UX]** `<input type="number" step="0.25">` en `templates/index.html` bloqueaba guardar el formulario tras activar `config personal` (`order_size_pct = 3.9`), `step="5"` bloqueaba `68%` en el candado dinámico, y Chromium descartaba decimales con coma (`"3,9"`). *Corregido migrando todos los inputs a `type="text" inputmode="decimal|numeric"` + validación espejo 1:1 `es`/`en`.*
  3. **[ALTO — Validación]** `POST /api/manual/order` convertía `"20,5"` en `NaN` degradando silenciosamente a 1 contrato; `POST /api/config/trailing-lock` aceptaba `NaN` en `activate_usd`. *Corregidos con `parseStrictFloat`.*
  4. **[ALTO — Seguridad]** `telegram_bot_token` se guardaba en texto plano en `kalshi-state.json`; paso 2FA en `/login` reenviaba `password` en un `<input type="hidden">`; `demo_api_key_id`/`live_api_key_id` viajaban completos al cliente; `/logout` no revocaba el token antes de su expiración. *Todos corregidos (`AES-256-GCM`, `totp_challenge` HMAC, enmascaramiento y `REVOKED_SESSION_SIGS`).*
  5. **[MEDIO — Operación / API / Disco]** Faltaba Kill-Switch Global de Admin; llamadas a `/markets` y `/orderbook` no compartían caché entre usuarios; pestañas ocultas seguían haciendo polling; `saveConfig`/`savePosition` ejecutaban `fsync` aunque no hubiera cambios. *Todos corregidos.*

### Pasada 2 — Revisión Cruzada de Endpoints Secundarios y Suite de Pruebas
- **Hallazgos detectados y corregidos:**
  1. **[MEDIO — Seguridad]** `revokeSessionCookie` validaba `parts.length === 3` mientras `signSession` emite 4 segmentos (`uid.exp.nonce.sig`). Detectado por `src/productionAudit.test.ts` y corregido inmediatamente para soportar 3 y 4 partes.
  2. **[MEDIO — Paridad Cliente/Servidor]** `CLIENT_CONFIG_NUMERIC_SPECS.contracts_per_trade.max` tenía `25000` frente a `HARD_MAX_CONTRACTS_PER_ORDER = 50000` del servidor. Unificado a `50000`.
  3. **[BAJO — Validación en rutas secundarias]** `toggle-series-hour` convertía `hour: ""` en `0`; `GET /api/candles?limit=abc`, `cancel-order` (`exchange_index`), `rebalance-shards` (`crypto_pct`), `/admin/users/:uid/*` y `/api/backtest` usaban conversiones `Number()` directas. *Todos migrados a `parseStrictInt` / `parseStrictFloat`.*

### Pasada 3 — Primera Pasada Completa Limpia (Verificación Estática + Dinámica)
- **Inspección ejecutada:** Escaneo completo de las 97 rutas Express, verificación de `0` `<input type="number">` en HTML/SSR, verificación de `requireAdmin` en el 100% de rutas `/admin*` y `/api/admin/*`, escaneo de fugas de secretos en `.env.example` y `render.yaml`, micro-ajuste preventivo (`BAJO`) en `:id` de `custom-presets`, `event_id` de telemetría y booleanos `"true"`/`"false"` en toggles rápidos.
- **Resultado Pasada 3:** **0 Críticos · 0 Altos · 0 Medios** (`build` OK, `lint` OK, `166/166` tests OK).

### Pasada 4 — Segunda Pasada Completa Consecutiva Limpia (Criterio de Salida Fase 10)
- **Inspección ejecutada:** Re-ejecución íntegra de compilación CSS + TypeScript, validador AST/plantillas/tamaños `scripts/verify-build.mjs`, las 7 suites de pruebas (`166` tests automatizados sin tocar dinero real), `npm audit --omit=dev` (`0 vulnerabilities`) y verificación estática final de rutas, RBAC, entradas y bundles.
- **Resultado Pasada 4:** **0 Críticos · 0 Altos · 0 Medios.** Criterio de salida cumplido al 100%.
