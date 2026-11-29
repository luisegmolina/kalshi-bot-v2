# Auditoría integral — Kalshi Quant Pro

**Repositorio:** `luisegmolina/kalshi-bot-v2`
**Fecha:** 2026-11-28
**Versión declarada:** `2.173.0`
**Alcance:** arquitectura activa, configuración, ciclo de trading, persistencia, API, interfaz, seguridad, instalación y verificaciones disponibles. No se conectó una cuenta Kalshi ni se enviaron órdenes reales.

## Resumen ejecutivo

La aplicación activa no es la antigua versión Python descrita en documentos heredados. Es un servicio Node.js/TypeScript con Express, plantillas Nunjucks y cliente web JavaScript, que ejecuta bots por usuario e integra Kalshi REST/WebSocket. El estado se mantiene en memoria y se persiste en un archivo JSON atómico con copia de respaldo; los secretos se cifran con AES-256-GCM.

La auditoría encontró y corrigió cuatro defectos de confiabilidad con impacto en operación: las solicitudes a Kalshi podían quedar esperando indefinidamente el cuerpo de una respuesta; una escritura asíncrona antigua podía reemplazar el estado de una escritura síncrona más reciente; el proceso continuaba ejecutando bots después de una excepción no capturada o un rechazo no manejado; y una excepción que escapara del ciclo principal podía dejar el bot marcado como activo aunque ya no procesara ciclos. También se conectaron las variables de endpoint ya documentadas, se validaron para evitar transporte sin cifrar y se alinearon las versiones del manifiesto y del lockfile. Se sustituyeron las guías heredadas que describían Python, SQLite y credenciales en texto plano.

La corrección no certifica la estrategia ni la operativa real. La ejecución con dinero real sigue condicionada por `ALLOW_LIVE_TRADING=1`; debe permanecer deshabilitada hasta completar pruebas demo, reconciliación de posiciones y validación de resultados fuera de muestra.

## Arquitectura y flujo

| Componente | Responsabilidad |
|---|---|
| `server.ts` | Express, autenticación/sesiones, autorización por rol, validación de solicitudes, límites de tasa, API, páginas SSR, telemetría y apagado. |
| `templates/index.html` | Panel principal Nunjucks, con autoescape habilitado. |
| `public/app-core.js`, `public/app-live.js`, `public/styles.css` | Interacción del panel, refresco de datos, controles de trading y estilos. |
| `src/botEngine.ts` | Instancia de trading por usuario, ciclo de escaneo, órdenes, posiciones, límites de riesgo, cierre y supervisión/reinicio. |
| `src/kalshiClient.ts`, `src/kalshiWs.ts` | Firma de solicitudes, API Trade v2, órdenes, posiciones, libros REST y streaming WebSocket. |
| `src/marketAnalyzer.ts`, `src/probModels.ts`, `src/orderbookFlow.ts`, `src/quantBoosters.ts` | Datos de mercado, indicadores, estimación probabilística, flujo L2 y señales auxiliares. |
| `src/positionSizing.ts`, `src/riskLocks.ts`, `src/executionOptimizer.ts` | Tamaño de orden, topes, protecciones de liquidez, límites y lógica de ejecución. |
| `src/database.ts` | Mapas en memoria, persistencia JSON, respaldo, cifrado de secretos, usuarios, posiciones, operaciones y logs. |
| `src/aiTrader.ts`, `src/telegramAlerts.ts`, `src/webPush.ts` | Integraciones opcionales de IA y notificaciones. |

Flujo: el panel autenticado envía una acción al servidor; este valida el usuario, el modo, los parámetros y los límites; el motor consulta datos del mercado y el libro, calcula las señales y envía órdenes firmadas a Kalshi; fills, cierres y posiciones se reflejan en el estado local y se persisten. El supervisor puede reanudar bots configurados tras el reinicio normal del servicio. El Kill Switch cancela órdenes resting; no equivale a liquidar posiciones ejecutadas.

## Bugs encontrados y corregidos

1. **Timeout parcial en respuestas de Kalshi.** El temporizador se cancelaba tras recibir las cabeceras, antes de leer `Response.text()`. Una respuesta con cuerpo lento podía dejar operaciones pendientes sin límite. El timeout ahora abarca la lectura completa del cuerpo y el error de lectura sigue la política de reintento GET existente. **Archivo:** `src/kalshiClient.ts`.
2. **Posible regresión del estado persistido.** Una escritura asíncrona podía terminar después de una escritura síncrona crítica y reemplazar el archivo con una instantánea anterior. Se incorporó una generación de persistencia; la escritura asíncrona descarta instantáneas obsoletas y comprueba la generación antes de hacer el reemplazo atómico. **Archivo:** `src/database.ts`.
3. **Continuación después de errores fatales.** Los handlers anteriores registraban excepciones/rechazos y mantenían el proceso vivo, aunque el estado del runtime podía ser inconsistente. Ahora el supervisor se detiene, se intenta cancelar órdenes resting mediante el Kill Switch, se esperan órdenes en vuelo, se vuelca el estado y el proceso termina con código `1`. El apagado normal detiene primero los bots y conserva la intención de reiniciarlos al volver a arrancar. **Archivo:** `server.ts`.
4. **Error inesperado del ciclo silenciado.** `start()` descartaba errores de `runLoop()`; un rechazo que escapara de sus manejadores podía dejar `running=true` sin ciclos futuros. Ahora registra el error y detiene el bot, deshabilitando el reinicio automático hasta que se reanude manualmente. **Archivo:** `src/botEngine.ts`.
5. **Endpoints configurados pero ignorados.** `.env.example` ofrecía `KALSHI_*_BASE_URL` y `KALSHI_*_WS_URL`, pero los clientes usaban constantes fijas. Se añadieron resolutores que leen esas variables, validan `https:`/`wss:` y rechazan credenciales, query o fragmentos; el default LIVE ahora coincide con el endpoint documentado en el ejemplo. Esos valores son configuración de confianza: las solicitudes REST firmadas envían autenticación al host configurado. **Archivos:** `src/kalshiEndpoints.ts`, `src/kalshiClient.ts`, `src/kalshiWs.ts`, `.env.example`.
6. **Lockfile fuera de sincronía.** La raíz de `package-lock.json` declaraba `2.130.0` mientras `package.json` declaraba `2.173.0`. Se alinearon ambos metadatos de versión. **Archivo:** `package-lock.json`.
7. **Instrucciones operativas obsoletas y contradictorias.** `GUIA_INSTALACION_UBUNTU.txt` e `INFORME_AUDITORIA.txt` describían `uvicorn`, SQLite y PEM en texto plano, componentes que no corresponden al código actual. Se reemplazaron por instrucciones Node.js y una referencia al presente informe. **Archivos:** `GUIA_INSTALACION_UBUNTU.txt`, `INFORME_AUDITORIA.txt`.

## Seguridad, riesgos y límites actuales

- **Autenticación:** sesiones firmadas HMAC en cookie `HttpOnly`/`SameSite=Lax`; las contraseñas usan PBKDF2; TOTP está disponible y los secretos sensibles de Kalshi, Telegram y TOTP se cifran en reposo. En producción, el servidor exige `SECRET_KEY`, `ENCRYPTION_KEY`, `ADMIN_PASS` y `ADMIN_USER`; la clave LIVE requiere además `ALLOW_LIVE_TRADING=1`.
- **API y navegador:** hay validación estricta de campos, verificación de origen para mutaciones, rate limiting de API, autoescape Nunjucks y cabeceras de seguridad. La protección CSRF depende de `Origin`/Fetch Metadata y de una configuración correcta del proxy; no se verificó un token CSRF independiente. La política de confianza de proxy debe coincidir con la topología real.
- **Almacenamiento:** el JSON completo se reescribe para persistir cambios; esto es apropiado para un proceso único y volúmenes modestos, pero no ofrece transacciones multi-proceso ni las garantías operativas de una base de datos. Los errores de escritura se registran y exponen en diagnóstico; deben vigilarse alertas y backups. Los secretos cifrados requieren conservar `ENCRYPTION_KEY` o el archivo maestro de desarrollo junto con el backup.
- **Órdenes y posiciones:** el estado local no sustituye la reconciliación autoritativa con Kalshi. Una caída de red durante una orden puede dejar incertidumbre entre la aceptación del exchange y la persistencia local; al reanudar, verificar fills, órdenes resting y posiciones remotas.
- **Riesgo financiero:** los límites de tamaño y pérdidas reducen exposición, pero no hacen segura una estrategia. La calibración de probabilidades, comisiones efectivas, slippage, liquidez, latencia y comportamiento en eventos extremos requieren pruebas históricas y demo. No se hizo backtest independiente ni orden real en esta auditoría.
- **Disponibilidad:** el almacén, sesiones revocadas, rate limits y supervisor son locales al proceso. Escalar horizontalmente requiere almacenamiento compartido transaccional, coordinación distribuida y límites de tasa compartidos.
- **Cadena de suministro:** `npm audit --omit=dev` reportó cero vulnerabilidades conocidas en dependencias de producción durante esta ejecución; eso no sustituye la actualización continua de paquetes ni una revisión del historial Git.

## Mejoras implementadas

- Timeout de red consistente hasta consumir la respuesta.
- Protección contra reemplazo de estado reciente por snapshot asíncrono obsoleto.
- Apagado fail-closed ante errores no manejados, con parada del bot y cancelación best-effort de órdenes resting.
- Parada persistente del bot cuando su ciclo asíncrono termina inesperadamente.
- Resolución validada de endpoints REST y WebSocket desde entorno.
- Sincronización de versión en `package.json`/lockfile y documentación coherente con la arquitectura activa.
- Pruebas focalizadas añadidas para los endpoints seguros, el timeout de cuerpo de respuesta y la carrera de persistencia entre escrituras asíncronas y síncronas.

## Validación ejecutada

- `npm ci` — dependencias restauradas desde `package-lock.json`; auditoría del gestor: **0 vulnerabilidades**.
- `npm test` — **178 pruebas, 8 suites, 0 fallos**.
- `npm run build` — **correcto**: Tailwind, compilación TypeScript y verificador del cliente.
- `npm run lint` — **correcto**: chequeo TypeScript y verificador del cliente.
- `npm audit --omit=dev` — **0 vulnerabilidades** conocidas en dependencias de producción.
- `git diff --check` — sin errores de whitespace después del ajuste documental.

Las pruebas nuevas cubren los overrides HTTPS/WSS, que el timeout de Kalshi permanece activo durante la lectura del cuerpo, que una instantánea asíncrona antigua no borra una escritura síncrona más reciente y que el bot se detiene de forma persistente ante un fallo inesperado del ciclo. No se probaron endpoints externos ni se enviaron órdenes de trading.

## Roadmap priorizado

1. **P0 — Reconciliación de arranque y ambigüedad de órdenes:** al iniciar/reanudar, consultar posiciones, órdenes resting, fills y settlements remotos; poner el bot en modo seguro si el estado remoto/local discrepa.
2. **P0 — Pruebas demo end-to-end:** cubrir fill parcial, timeout después de aceptación, cancelación, TP/SL, reinicio y recuperación; documentar un checklist para mantener LIVE deshabilitado hasta completarlo.
3. **P1 — Persistencia transaccional y copias verificables:** migrar de snapshot JSON a SQLite/PostgreSQL según el modelo de despliegue; añadir escrituras transaccionales, migraciones, restauración probada y alertas ante fallos de disco.
4. **P1 — CSRF y proxy explícitos:** adoptar token CSRF para formularios y acciones con cookie; configurar rangos de proxy confiables por entorno y probar Host/Origin/Fetched Metadata a través del proxy real.
5. **P1 — Observabilidad operativa:** readiness separada de liveness, métricas de retraso de persistencia, estado de reconciliación, órdenes ambiguas y fallos de cancelación; límites y expiración estrictos para cachés en memoria.
6. **P2 — Validación estadística y costes:** backtest reproducible con datos históricos, separación temporal train/test, calibración probabilística y modelado de comisiones, slippage y liquidez observada.
7. **P2 — Mantenibilidad del servidor:** dividir `server.ts` por dominios/rutas y definir esquemas tipados compartidos entre UI/API; reforzar compilación estricta de TypeScript de forma gradual.
8. **P2 — Seguridad de dependencias y secretos:** automatizar `npm audit`/actualizaciones, rotación documentada de `ENCRYPTION_KEY`, revisión de backups y escaneo continuo de secretos del historial Git.

## Ampliación Modo Pro: perfiles, modelos y experiencia de usuario

### Fase 1 — Diagnóstico crítico

- **Muestra de calibración inflada:** el calibrador consideraba cada entrada repetida del mismo ticker como una observación independiente, aunque todas compartían resultado de liquidación. Además, destacaba como “mejor” un modelo con una sola muestra. Esto podía sobreponderar rondas con reentradas y presentar una ventaja accidental como evidencia.
- **Entrada numérica inválida en modelos:** las CDF normal y Student-t convertían `NaN` en probabilidad cero; el clamp podía terminar transformándola en una predicción extrema de 1%. Una métrica de mercado no finita también podía contaminar los resultados del ensemble.
- **Puntuación del selector mal descrita:** el selector puntúa reglas y margen entre perfiles, no una probabilidad calibrada ni rentabilidad estimada. La interfaz la presentaba como “confianza” y sugería que activaba el perfil “más rentable”.
- **Riesgo de confusión LIVE:** las tarjetas usaban “ACTIVAR LIVE” aunque aplicar el perfil solo configura parámetros; no habilita LIVE ni inicia el bot. Cinco columnas y textos de 9–10 px hacían difíciles de leer los detalles.
- **Límites de la evaluación:** los cinco modelos (GBM, Parkinson + drift, Student-t con saltos, OU y ensemble adaptativo) se revisaron sin alterar sus fórmulas ni pesos. No hay un conjunto histórico independiente adjunto que permita justificar un cambio de estrategia, parámetros o selector de órdenes. El selector de perfiles conserva límites de capital, modo, credenciales y topes de riesgo por diseño.

### Fase 2 — Plan de mejora aplicado

1. Usar una única predicción —la primera entrada con telemetría válida en orden cronológico— por ticker liquidado.
2. Añadir intervalos bootstrap del 95% al Brier por modelo y no declarar ganador automáticamente con la misma muestra descriptiva.
3. Hacer que entradas numéricas inválidas produzcan una salida neutral y claramente marcada, no una señal extrema.
4. Aumentar legibilidad y jerarquía en perfiles/calibración; describir con precisión el carácter heurístico y separar elegibilidad LIVE de activación.
5. Mantener sin cambios la ejecución, límites, fórmulas de trading y gates de LIVE mientras no exista validación temporal independiente.

### Fase 3 — Cambios de código realizados

- `src/analytics.ts`: orden cronológico determinista; deduplicación a nivel ticker/ronda; muestra total basada en rondas; intervalo bootstrap reproducible de 1.000 réplicas para el Brier de cada modelo; campos del modelo ganador permanecen nulos para impedir una selección automática basada en la misma muestra.
- `src/probModels.ts`: `normalCdf` y `studentTCdf` devuelven 0.5 ante `NaN` y Student-t también neutraliza grados de libertad no finitos. `computeAllProbModels` devuelve probabilidades neutrales, confianza 0 y `INVALID_INPUT` cuando faltan valores numéricos requeridos o no son finitos.
- `src/improvements.test.ts`, `src/probModels.test.ts`: regresiones para entradas repetidas en una ronda, intervalos bootstrap, ausencia de ganador, `NaN` en CDF/modelos y salida neutral.
- `templates/index.html`: tarjetas de perfiles más legibles y adaptables (1/2/3/4 columnas según viewport); etiquetas LIVE inequívocas (“ELEGIBLE EN LIVE” no significa activo), estado DEMO/descartado; métricas con textos mayores. Las vistas de selector y calibración explican límites y alcance.
- `public/app-live.js`, `public/app-core.js`: muestran “ajuste heurístico /100” en lugar de confianza porcentual para el selector; resumen de calibración por rondas únicas, intervalo 95% y sin ganador; traducciones actualizadas.
- `public/styles.css`: artefacto reconstruido por Tailwind.

### Validación de esta ampliación

- `npm test`: **180 pruebas, 8 suites, 0 fallos** (ejecución completa; no se enviaron órdenes).
- `npm run build`: correcto; Tailwind, TypeScript y `scripts/verify-build.mjs`.
- `npm run lint`: correcto; `tsc --noEmit` y verificación de integridad del cliente.
- `git diff --check`: sin errores de whitespace.

No se ejecutó una instancia visual de la app: el puerto local previamente probado pertenecía a otro servicio. No se conectó Kalshi, no se verificaron credenciales, no se habilitó `ALLOW_LIVE_TRADING` y no se hizo despliegue. Los resultados del calibrador son descriptivos: rondas consecutivas pueden seguir correlacionadas; los intervalos no son una prueba de rentabilidad, no corrigen por todos los segmentos/regímenes ni sustituyen un backtest temporal fuera de muestra.

## Auditoría de Limpieza para Producción, Consolidación de 6 Perfiles, Auto-Cambio & Seguridad (2026-11-29)

### Investigación Kalshi 15m (Fuentes Verificadas)
- **Liquidación BRTI / CF Benchmarks:** los contratos de 15 minutos en cripto liquidan usando el promedio aritmético simple de los últimos 60 valores de 1 segundo del CF Benchmarks Real-Time Index (RTI) antes del cierre del bloque (fuentes: `kalshi.com` help center y `cfbenchmarks.com`).
- **Comisiones cuadráticas Kalshi:** Taker `ceil(0.07 × C × P × (1 - P))` y Maker `ceil(0.0175 × C × P × (1 - P))` (ahorro del 75% en comisiones usando órdenes `post_only` en el libro; liquidación final a $1/$0 sin fee de salida).
- **Límites y flags de API Trade v2:** `post_only` garantiza ejecución Maker; `reduce_only` solo es válido con `time_in_force: "immediate_or_cancel"` (IOC); rate limits separados para lectura/escritura.

### Hallazgos Críticos / Altos / Medios Corregidos
1. **[ALTA — Seguridad] Bypass de `ALLOW_LIVE_TRADING` en `POST /config` (`server.ts`):** `POST /config` permitía guardar `mode: "live"` incluso con `ALLOW_LIVE_TRADING != "1"`. Corregido con rechazo inmediato HTTP `403` antes de procesar parámetros.
2. **[MEDIA — Seguridad] Hueco CSRF sin cabecera `Origin` (`server.ts`):** Las peticiones mutantes sin `Origin` pero con `Referer` de otro origen no se validaban. Corregido verificando el host de `Referer` frente al `Host` esperado y devolviendo HTTP `403`.
3. **[ALTA — Compilación Render] Error `TS2304` en `server.ts` (`auto_select_profile`):** `auto_select_profile` se usaba antes de su declaración al comprobar `admin_strategy_override`. Corregido declarando la constante antes del guard y reutilizándola en `saveConfig`.
4. **[MEDIA — Validación] Límites de Stop Loss por perfil y defaults obsoletos (`src/configValidation.ts`, `src/presets.ts`, `server.ts`):** Se reemplazó la validación global única por rangos validados específicos por estrategia (`STRATEGY_SL_BOUNDS` / `getProfileSlBounds`), se alinearon los defaults Mid-Round a `6.0m / 0.45× ATR`, se saneó `sanitizeCustomPresetSettings` (clamp de SL + bloqueo de `admin_strategy_override`) y se eliminó la opción muerta `copilot_manual`.
5. **[MEDIA — Estrategias y Auto-Cambio] Consolidación de 10 → 6 perfiles canónicos y control de histéresis (`src/presets.ts`, `src/autoProfileSelector.ts`, `src/botEngine.ts`, `server.ts`):** Se consolidó el catálogo visible a 6 perfiles distintos (`ai_hibrido`, `ganar_ronda`, `automata_15m`, `conservador`, `endgame_safe`, `reversion_finde`) preservando los 4 alias heredados (`equilibrado`, `micro`, `maker`, `caza_latigazos`) ocultos para compatibilidad retroactiva y manteniendo **Endgame 1:30 siempre activo** (`auto_endgame_harvest = 1`). El auto-cambio exige ventaja de puntuación `≥ 4 pts`, confirmación `≥ 2` ticks consecutivos y cooldown de `15m`, registra el historial en `bot.autoSwitchHistory` y respeta el **Override Manual del Admin** (`POST /api/admin/strategy-override`, alcance usuario o global).
6. **[MEDIA — UI e i18n] Limpieza de pantallas y paridad bilingüe ES/EN (`templates/index.html`, `public/app-core.js`, `public/app-live.js`):** Se dejaron visibles sobre el pliegue la Gráfica 15m + Ticket de Ejecución, agrupando Plan Diario/Escudos, Diagnóstico del Motor, Backtests, Presets Guardados, Propulsores Avanzados, Alertas/Telegram y 2FA en paneles colapsables `<details>`. Se actualizó el contador lateral a `6`, se corrigió el recorte del sub-header a `1440px`, se añadió el visor dinámico de rango SL (`#cfgSlBoundsHint`), historial de auto-cambio + Override Admin (`#autoSwitchAuditPanel`), y traducción completa ES/EN con helpers `Intl.NumberFormat`/`Intl.DateTimeFormat`.

### Validación Ejecutada (2026-11-29)
- `NODE_ENV=test npx --yes tsx --test src/*.test.ts`: **205 / 205 pruebas aprobadas (9 suites, 0 fallos)**, incluyendo `src/productionCleanupAudit.test.ts`.
- `npm run build` (`tailwindcss` + `tsc` + `scripts/verify-build.mjs`) y `npm run lint`: **0 errores**; los tres bundles (`templates/index.html`, `public/app-core.js`, `public/app-live.js`) permanecen bajo `< 240 KB`.
- Verificación visual en navegador real Chromium headless (`1440×900` escritorio + `390×844` móvil): **0 errores y 0 advertencias en consola**, sin desbordamiento horizontal, 6 tarjetas canónicas activas, cambio ES ↔ EN verificado en vivo y actualización dinámica de límites SL por estrategia.

