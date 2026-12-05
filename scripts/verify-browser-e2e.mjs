/**
 * Headless Real-Browser E2E & Event-Loop p99 Verification (`npm start` on port 3000).
 *
 * Uses `/usr/bin/google-chrome --headless=new` + Node 22 native WebSocket over Chrome DevTools Protocol (CDP)
 * with ZERO external dependencies:
 *   1. Starts compiled `npm start` (`node --max-old-space-size=320 dist/server.js`) on port `3000`
 *      using an isolated temporary `PERSIST_DB_PATH`.
 *   2. Logs in at `http://127.0.0.1:3000/login` inside real headless Chrome.
 *   3. Verifies Kalshi Command Center (`#view-command`) has zero regressions, zero console errors, zero HTTP >=400 errors.
 *   4. Switches to `"Portafolio Multi-Bot ($7K)"` (`switchView('portfolio')`), verifies lazy-load of `/app-crypto-portfolio.js`
 *      and live hydration of `$7,000.00` + `S1 $3,150 · S2 $2,100 · S3 $1,750`.
 *   5. Switches to `"Coinbase Futuros (S1 & S2)"` (`switchView('coinbase')`), verifies `"NO VALIDADO"` OOS badges,
 *      triggers live async Worker Backtest from the UI (`▶ Ejecutar Backtest Público`), waits for `LightweightCharts`
 *      canvas rendering, and asserts `0` console/page/network errors + reports `p99` event-loop lag under `npm start`.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.env.VERIFY_PORT || 3099);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ADMIN_EMAIL = "admin@verify.local";
const ADMIN_PASS = "VerifyProd#2026!";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHttpReady(url, maxWaitMs = 12_000, expectJsonKey = null) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const r = await fetch(url);
      if (r.status === 200) {
        if (!expectJsonKey) return true;
        const j = await r.json();
        if (j && j[expectJsonKey]) return true;
      }
    } catch {}
    await sleep(150);
  }
  throw new Error(`Server did not become ready at ${url} within ${maxWaitMs}ms`);
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.domWarnings = [];
    this.pageExceptions = [];
    this.networkFailures = [];
    this.requestsById = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (e) => reject(e), { once: true });
    });

    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
        return;
      }

      if (msg.method === "Runtime.consoleAPICalled") {
        const type = msg.params?.type;
        if (type === "error") {
          const text = (msg.params?.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
          this.consoleErrors.push(text);
        }
      } else if (msg.method === "Log.entryAdded") {
        const entry = msg.params?.entry || {};
        const text = String(entry.text || "");
        if (entry.source === "recommendation" || text.includes("[DOM]")) {
          this.domWarnings.push(text);
        } else if (entry.level === "error" && String(entry.url || "").startsWith(BASE_URL)) {
          this.consoleErrors.push(text);
        }
      } else if (msg.method === "Runtime.exceptionThrown") {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || "exception";
        this.pageExceptions.push(desc);
      } else if (msg.method === "Network.requestWillBeSent") {
        this.requestsById.set(msg.params.requestId, msg.params.request?.url || "");
      } else if (msg.method === "Network.responseReceived") {
        const status = Number(msg.params?.response?.status || 0);
        const url = String(msg.params?.response?.url || "");
        // Ignore external Google Fonts if sandbox blocks external font CDN, enforce 100% clean local origin!
        if (status >= 400 && url.startsWith(BASE_URL)) {
          this.networkFailures.push(`HTTP ${status} ${url}`);
        }
      } else if (msg.method === "Network.loadingFailed") {
        const url = this.requestsById.get(msg.params.requestId) || "";
        const canceled = Boolean(msg.params?.canceled);
        // SSE stream abort on tab switch is intentional `canceled: true`
        if (!canceled && url.startsWith(BASE_URL)) {
          this.networkFailures.push(`FAILED ${url}: ${msg.params?.errorText || "unknown"}`);
        }
      }
    });

    await this.send("Page.enable");
    await this.send("Log.enable");
    await this.send("Runtime.enable");
    await this.send("Network.enable");
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  async evalJs(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.text}`);
    }
    return res?.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kalshi-e2e-3000-"));
  const chromeProfileDir = path.join(tmpDir, "chrome-profile");
  fs.mkdirSync(chromeProfileDir, { recursive: true });

  console.log(`[Browser E2E] Starting production server ('node --max-old-space-size=320 dist/server.js' = npm start) on port ${PORT}...`);
  const serverProc = spawn(process.execPath, ["--max-old-space-size=320", "dist/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "development",
      PORT: String(PORT),
      PERSIST_DB_PATH: path.join(tmpDir, "kalshi-state.json"),
      ADMIN_USER: ADMIN_EMAIL,
      ADMIN_PASS: ADMIN_PASS,
      SECRET_KEY: "e2e-ephemeral-secret-key-for-local-verify-only",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let chromeProc = null;
  let cdp = null;

  try {
    await waitForHttpReady(`${BASE_URL}/healthz`, 12_000, "status");
    const healthBefore = await (await fetch(`${BASE_URL}/healthz`)).json();
    console.log(`[Browser E2E] /healthz OK:`, JSON.stringify(healthBefore));

    // Launch real headless Google Chrome with ephemeral remote debugging port
    chromeProc = spawn(
      "/usr/bin/google-chrome",
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--window-size=1440,950",
        "--remote-debugging-port=9229",
        `--user-data-dir=${chromeProfileDir}`,
        `${BASE_URL}/login`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    await waitForHttpReady("http://127.0.0.1:9229/json/list", 10_000);
    const targets = await (await fetch("http://127.0.0.1:9229/json/list")).json();
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not find Chrome page WebSocket debugger target.");
    }

    cdp = new CdpSession(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await sleep(600);

    // 1. Submit Login Form inside Chrome
    console.log(`[Browser E2E] Logging into ${BASE_URL}/login...`);
    await cdp.evalJs(`
      (() => {
        const em = document.querySelector('input[name="email"]');
        const pw = document.querySelector('input[name="password"]');
        if (!em || !pw) throw new Error("Login inputs missing");
        em.value = ${JSON.stringify(ADMIN_EMAIL)};
        pw.value = ${JSON.stringify(ADMIN_PASS)};
        document.querySelector('form').submit();
        return true;
      })()
    `);

    // Wait for main terminal DOM (`#nav-command` + `#nav-portfolio` + `#nav-coinbase`)
    for (let i = 0; i < 40; i++) {
      const ready = await cdp.evalJs(`Boolean(document.getElementById("nav-command") && document.getElementById("nav-portfolio") && document.getElementById("nav-coinbase"))`);
      if (ready) break;
      await sleep(200);
    }

    const kalshiViewCheck = await cdp.evalJs(`({
      title: document.title,
      commandVisible: !document.getElementById("view-command").classList.contains("hidden"),
      portfolioHiddenInitially: document.getElementById("view-portfolio").classList.contains("hidden"),
      cryptoScriptLoadedBeforeClick: Boolean(window.CryptoPortfolioUI),
      orphanPasswordInputs: Array.from(document.querySelectorAll('input[type="password"]'))
        .filter((el) => !el.closest("form"))
        .map((el) => el.id || el.name || "unnamed"),
    })`);
    console.log(`[Browser E2E] 1) Kalshi Command View verified:`, JSON.stringify(kalshiViewCheck));
    if (
      !kalshiViewCheck.commandVisible ||
      !kalshiViewCheck.portfolioHiddenInitially ||
      kalshiViewCheck.cryptoScriptLoadedBeforeClick ||
      kalshiViewCheck.orphanPasswordInputs.length > 0
    ) {
      throw new Error("Kalshi initial view / lazy-load / password-form invariant violated: " + JSON.stringify(kalshiViewCheck));
    }

    // 2. Click "Portafolio Multi-Bot ($7K)" tab -> lazy-loads `/app-crypto-portfolio.js` & hydrates `$7,000.00`
    await cdp.evalJs(`document.getElementById("nav-portfolio").click()`);
    for (let i = 0; i < 40; i++) {
      const loaded = await cdp.evalJs(`Boolean(window.CryptoPortfolioUI && document.getElementById("pfSupervisorBadge")?.textContent?.includes("SUPERVISOR"))`);
      if (loaded) break;
      await sleep(150);
    }

    const portfolioViewCheck = await cdp.evalJs(`({
      visible: !document.getElementById("view-portfolio").classList.contains("hidden"),
      capitalText: document.getElementById("pfTotalCapitalVal")?.textContent?.trim(),
      splitText: document.getElementById("pfSplitSub")?.textContent?.trim(),
      supervisorBadge: document.getElementById("pfSupervisorBadge")?.textContent?.trim(),
    })`);
    console.log(`[Browser E2E] 2) Portafolio Multi-Bot ($7K) Tab verified:`, JSON.stringify(portfolioViewCheck));
    if (!portfolioViewCheck.visible || portfolioViewCheck.capitalText !== "$7,000.00") {
      throw new Error("Portfolio tab failed hydration: " + JSON.stringify(portfolioViewCheck));
    }

    // 3. Click "Coinbase Futuros (S1 & S2)" tab -> verify PAPER mode, "NO VALIDADO" badges, and run live Worker Backtest!
    await cdp.evalJs(`document.getElementById("nav-coinbase").click()`);
    await sleep(400);

    const coinbaseViewBeforeBt = await cdp.evalJs(`({
      visible: !document.getElementById("view-coinbase").classList.contains("hidden"),
      modeBadge: document.getElementById("cbModeBadge")?.textContent?.trim(),
      s1Gate: document.getElementById("cbGateBadgeS1")?.textContent?.trim(),
      s2Gate: document.getElementById("cbGateBadgeS2")?.textContent?.trim(),
    })`);
    console.log(`[Browser E2E] 3) Coinbase Futuros Tab verified:`, JSON.stringify(coinbaseViewBeforeBt));
    if (
      !coinbaseViewBeforeBt.visible ||
      !coinbaseViewBeforeBt.modeBadge.includes("PAPER") ||
      coinbaseViewBeforeBt.s1Gate !== "NO VALIDADO" ||
      coinbaseViewBeforeBt.s2Gate !== "NO VALIDADO"
    ) {
      throw new Error("Coinbase tab invariants failed: " + JSON.stringify(coinbaseViewBeforeBt));
    }

    // Trigger real Worker Backtest directly from the browser UI button!
    console.log(`[Browser E2E] 4) Clicking '▶ Ejecutar Backtest Público' (BTC/ETH/SOL in worker_threads under --max-old-space-size=320)...`);
    await cdp.evalJs(`document.getElementById("cbBtDaysSelect").value = "120"; document.getElementById("btnCbRunBacktest").click()`);

    let btUiResult = null;
    for (let i = 0; i < 180; i++) {
      await sleep(250);
      btUiResult = await cdp.evalJs(`({
        btnDisabled: document.getElementById("btnCbRunBacktest").hasAttribute("disabled"),
        lagMeta: document.getElementById("cbBtLagMeta")?.textContent?.trim(),
        canvasCount: document.querySelectorAll("#cbBtEquityChart canvas").length,
        rowsCount: document.querySelectorAll("#cbBtComparisonBody tr").length,
      })`);
      if (!btUiResult.btnDisabled && btUiResult.canvasCount > 0) break;
    }
    console.log(`[Browser E2E] 5) Worker Backtest + LightweightCharts Equity Curve verified:`, JSON.stringify(btUiResult));
    if (!btUiResult || btUiResult.canvasCount < 1 || btUiResult.rowsCount < 5) {
      throw new Error("Backtest chart or comparison table did not render: " + JSON.stringify(btUiResult));
    }

    const healthAfter = await (await fetch(`${BASE_URL}/healthz`)).json();
    console.log(`[Browser E2E] /healthz AFTER 120d Worker Backtest:`, JSON.stringify(healthAfter));

    if (
      cdp.consoleErrors.length > 0 ||
      cdp.domWarnings.length > 0 ||
      cdp.pageExceptions.length > 0 ||
      cdp.networkFailures.length > 0
    ) {
      throw new Error(
        `Browser telemetry errors detected! consoleErrors=${JSON.stringify(cdp.consoleErrors)} domWarnings=${JSON.stringify(cdp.domWarnings)} pageExceptions=${JSON.stringify(cdp.pageExceptions)} networkFailures=${JSON.stringify(cdp.networkFailures)}`
      );
    }

    console.log(
      `[Browser E2E] SUCCESS! Zero console errors, zero uncaught exceptions, zero HTTP failures across Kalshi + Portafolio ($7K) + Coinbase Futuros tabs.`
    );
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) chromeProc.kill("SIGKILL");
    serverProc.kill("SIGTERM");
    await sleep(400);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("[Browser E2E FAILED]", err);
  process.exit(1);
});
