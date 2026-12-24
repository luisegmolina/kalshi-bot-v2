import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import nunjucks from "nunjucks";
import { CONFIG_BACKUP_APP_VERSION } from "./configBackup.js";
import { DEFAULT_COINBASE_USER_CONFIG } from "./database.js";
import { KALSHI_15M_CATALOG } from "./kalshiSeries.js";

function renderIndexHtml(): string {
  const templatesDir = path.join(process.cwd(), "templates");
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(templatesDir), {
    autoescape: true,
  });
  env.addFilter("format", (fmt: string, val: unknown) => {
    const n = Number(val);
    const m = String(fmt || "").match(/%\.(\d+)f/);
    if (m && Number.isFinite(n)) return n.toFixed(Number(m[1]));
    return String(val ?? "");
  });
  env.addFilter("tojson", (val: unknown) => JSON.stringify(val ?? null));
  return env.render("index.html", {
    app_version: "2.188.0",
    user: { id: 1, email: "test@local", role: "admin" },
    running: false,
    balance: 120.5,
    today_spend: 0,
    open_positions: [],
    sub_active: true,
    sub_days_left: null,
    active_profile_label: "Autómata 15m",
    kalshi_15m_catalog: KALSHI_15M_CATALOG,
    presets_cfg: {},
    active_presets_cfg: {},
    creds_summary: {
      active_configured: false,
      demo_configured: false,
      live_configured: false,
      active_key_id_masked: "",
      demo_key_id_masked: "",
      live_key_id_masked: "",
    },
    cfg: {
      mode: "demo",
      series_ticker: "KXBTC15M",
      strategy_mode: "smart_15m_automaton",
      prob_model: "ensemble",
      order_size_pct: 2.5,
      max_order_usd: 20,
      max_daily_spend_usd: 100,
      max_daily_profit_usd: 40,
      multi_series_scan: 1,
      enabled_series: ["KXBTC15M", "KXETH15M"],
      auto_scale_daily_locks: 1,
      trailing_equity_lock_enabled: 1,
      trailing_lock_activate_usd: 25,
      trailing_lock_keep_pct: 65,
    },
  });
}

function extractFunctionSource(code: string, fnName: string): string {
  const marker = `function ${fnName}(`;
  const start = code.indexOf(marker);
  assert.ok(start >= 0, `Function ${fnName} must exist`);
  const braceStart = code.indexOf("{", start);
  assert.ok(braceStart >= 0, `Opening brace for ${fnName} must exist`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < code.length; i++) {
    const ch = code[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return code.slice(start, i + 1);
    }
  }
  throw new Error(`Could not find closing brace for ${fnName}`);
}

class MiniClassList {
  private classes: Set<string>;
  constructor(initial: string[] = []) {
    this.classes = new Set(initial);
  }
  add(...names: string[]) {
    for (const n of names) if (n) this.classes.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.classes.delete(n);
  }
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.classes.has(name)) {
        this.classes.delete(name);
        return false;
      }
      this.classes.add(name);
      return true;
    }
    if (force) this.classes.add(name);
    else this.classes.delete(name);
    return force;
  }
  contains(name: string) {
    return this.classes.has(name);
  }
}

class MiniElement {
  id: string;
  classList: MiniClassList;
  innerHTML = "";
  textContent = "";
  attrs: Record<string, string> = {};
  parent: MiniElement | null = null;
  constructor(id: string, initialClasses: string[] = [], parent: MiniElement | null = null) {
    this.id = id;
    this.classList = new MiniClassList(initialClasses);
    this.parent = parent;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  closest(selector: string): MiniElement | null {
    const targetId = selector.startsWith("#") ? selector.slice(1) : "";
    let cur: MiniElement | null = this;
    while (cur) {
      if (targetId && cur.id === targetId) return cur;
      cur = cur.parent;
    }
    return null;
  }
  isEffectivelyVisible(): boolean {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.classList.contains("hidden")) return false;
      cur = cur.parent;
    }
    return true;
  }
}

test("V2.188.0 UI DOM: #slPausedSeriesBar and Kalshi 15m mobile controls/alerts live strictly inside #view-command (En Vivo)", () => {
  const html = renderIndexHtml();

  const mainStart = html.indexOf("<main ");
  const cmdStart = html.indexOf('<section id="view-command"');
  const cmdEnd = html.indexOf("</section>", cmdStart);
  assert.ok(mainStart > 0 && cmdStart > mainStart && cmdEnd > cmdStart, "#view-command must exist inside <main>");

  const beforeMain = html.slice(0, mainStart);
  const viewCommandHtml = html.slice(cmdStart, cmdEnd);
  const afterCommand = html.slice(cmdEnd);

  // Primary requirement: #slPausedSeriesBar MUST live inside #view-command and NOWHERE else
  assert.ok(viewCommandHtml.includes('id="slPausedSeriesBar"'), "#slPausedSeriesBar must be inside #view-command");
  assert.ok(!beforeMain.includes('id="slPausedSeriesBar"'), "#slPausedSeriesBar must NOT be rendered outside <main>");
  assert.ok(!afterCommand.includes('id="slPausedSeriesBar"'), "#slPausedSeriesBar must NOT appear in any other tab");

  // Also ensure Kalshi-only pause/degraded/mobile quick bar are strictly inside #view-command (never leaking into Coinbase Futuros)
  for (const kalshiOnlyId of ["pauseBanner", "connDegradedBanner", "mobKalshiQuickBar"]) {
    assert.ok(viewCommandHtml.includes(`id="${kalshiOnlyId}"`), `#${kalshiOnlyId} must be inside #view-command`);
    assert.ok(!beforeMain.includes(`id="${kalshiOnlyId}"`), `#${kalshiOnlyId} must NOT appear above <main>`);
    assert.ok(!afterCommand.includes(`id="${kalshiOnlyId}"`), `#${kalshiOnlyId} must NOT appear inside Coinbase/Bitácora/Config/APIs`);
  }

  // Sticky HUD tags Kalshi 15m header elements with hud-kalshi-only and provides Coinbase context title
  const hdrStart = html.indexOf('id="stickyTelemetryHud"');
  const hdrEnd = html.indexOf("</header>", hdrStart);
  assert.ok(hdrStart > 0 && hdrEnd > hdrStart);
  const headerHtml = html.slice(hdrStart, hdrEnd);
  assert.ok(headerHtml.includes('data-view-scope="kalshi"'), "Sticky HUD must initialize with data-view-scope='kalshi'");
  assert.ok(headerHtml.includes('id="hudCoinbaseContextTitle" data-hud-scope="coinbase"'), "Sticky HUD must include Coinbase context header label");
  for (const id of [
    "hdrCountdownBox",
    "hdrSignalBadge",
    "hdrBotStatusPill",
    "hdrModeSwitchBtn",
    "hdrBalanceBox",
    "hudKalshiSpotRow",
    "stickyPositionsStrip",
    "stickyEndgameStrip",
  ]) {
    assert.ok(
      headerHtml.includes(`id="${id}"`) && new RegExp(`id="${id}"[^>]*data-hud-scope="kalshi"`).test(headerHtml),
      `#${id} must carry data-hud-scope="kalshi" so dynamic className updates never leak it into Coinbase Futuros`
    );
  }
});

test("V2.188.0 UI State: #slPausedSeriesBar is visible ONLY when active tab is En Vivo and sl_paused_series is non-empty", () => {
  const coreJs = fs.readFileSync(path.join(process.cwd(), "public", "app-core.js"), "utf-8");
  const liveJs = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf-8");

  const viewIds = [
    "command",
    "strategies",
    "coinbase",
    "portfolio",
    "coinbase-charts",
    "coinbase-analytics",
    "analytics",
    "config",
    "apis",
  ];
  const sections = new Map<string, MiniElement>();
  for (const v of viewIds) {
    sections.set(v, new MiniElement(`view-${v}`, v === "command" ? ["view-section"] : ["view-section", "hidden"]));
  }
  const viewCommand = sections.get("command")!;
  const slBar = new MiniElement("slPausedSeriesBar", ["hidden"], viewCommand);
  const hud = new MiniElement("stickyTelemetryHud", []);
  hud.setAttribute("data-view-scope", "kalshi");
  const apiBanner = new MiniElement("apiBanner", []);

  const byId = new Map<string, MiniElement>([
    ["slPausedSeriesBar", slBar],
    ["stickyTelemetryHud", hud],
    ["apiBanner", apiBanner],
  ]);
  for (const [, el] of sections) byId.set(el.id, el);

  const sandbox: Record<string, any> = {
    STATE: {
      view: "command",
      hasApiKeys: false,
      sidebarOpen: false,
      live: { sl_paused_series: [], paused_series: [] },
      slPausedSeries: [],
      series: "KXBTC15M",
    },
    tvChart: null,
    window: { scrollTo: () => {} },
    requestAnimationFrame: () => {},
    setTimeout: () => {},
    document: {
      getElementById: (id: string) => byId.get(id) || null,
      querySelectorAll: (sel: string) => {
        if (sel === ".view-section") return Array.from(sections.values());
        return [];
      },
    },
    esc: (s: unknown) => String(s ?? ""),
    tr: (es: string) => es,
    getSidebarIsMobile: () => true,
    closeSidebar: () => {},
    syncFixedHudSpacer: () => {},
    connectChartStream: () => {},
    disconnectChartStream: () => {},
    refreshProbModels: () => {},
    loadAnalytics: () => {},
    highlightActivePresetCard: () => {},
    renderCustomPresets: () => {},
    loadLocalMlStatus: () => {},
    syncEndgameSoundButtonUi: () => {},
    ensureCryptoPortfolioBundleLoaded: () => {},
    syncApisTabConnectionUi: () => {},
  };

  const scriptSrc = [
    extractFunctionSource(coreJs, "isKalshiLiveView"),
    extractFunctionSource(coreJs, "isCoinbaseView"),
    extractFunctionSource(liveJs, "formatSlMmSs"),
    extractFunctionSource(liveJs, "renderSlPausedBar"),
    extractFunctionSource(coreJs, "switchView"),
  ].join("\n\n");

  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox);

  const samplePaused = [
    { series: "KXBTC15M", asset: "BTC", remaining_s: 615 },
    { series: "KXETH15M", asset: "ETH", remaining_s: 420 },
  ];

  // 1) En Vivo with empty sl_paused_series -> hidden
  sandbox.STATE.live = { sl_paused_series: [] };
  sandbox.renderSlPausedBar(sandbox.STATE.live.sl_paused_series);
  assert.equal(slBar.isEffectivelyVisible(), false, "Banner must stay hidden when sl_paused_series is empty");
  assert.equal(slBar.innerHTML, "");

  // 2) En Vivo with 2 paused series -> visible with per-market Reactivar + Reactivar todos
  sandbox.STATE.live = { sl_paused_series: samplePaused };
  sandbox.renderSlPausedBar(sandbox.STATE.live.sl_paused_series);
  assert.equal(slBar.isEffectivelyVisible(), true, "Banner must be visible in En Vivo when sl_paused_series has entries");
  assert.ok(slBar.innerHTML.includes("Pausa individual por 2 Stop Loss"), "Banner must render Spanish pause label");
  assert.ok(slBar.innerHTML.includes("unpauseSlSeries('KXBTC15M'"), "Banner must include per-market Reactivar for BTC");
  assert.ok(slBar.innerHTML.includes("unpauseSlSeries('KXETH15M'"), "Banner must include per-market Reactivar for ETH");
  assert.ok(slBar.innerHTML.includes("unpauseSlSeries('ALL'"), "Banner must include Reactivar todos for >= 2 markets");
  assert.equal(hud.getAttribute("data-view-scope"), "kalshi");

  // 3) Switching to Coinbase Futuros (and sub-tabs), Bitácora, Configuración, APIs, Estrategias MUST hide banner
  const nonLiveViews = [
    "coinbase",
    "portfolio",
    "coinbase-charts",
    "coinbase-analytics",
    "analytics",
    "logs",
    "config",
    "apis",
    "strategies",
  ];
  for (const v of nonLiveViews) {
    sandbox.switchView(v);
    assert.equal(
      slBar.classList.contains("hidden"),
      true,
      `#slPausedSeriesBar must have .hidden class on view '${v}'`
    );
    assert.equal(
      slBar.isEffectivelyVisible(),
      false,
      `#slPausedSeriesBar must NOT be visible on view '${v}'`
    );
    assert.equal(
      viewCommand.classList.contains("hidden"),
      true,
      `#view-command must be hidden on view '${v}'`
    );

    // Simulate a background live poll arriving with active sl_paused_series while on non-live tab
    sandbox.renderSlPausedBar(samplePaused);
    assert.equal(
      slBar.isEffectivelyVisible(),
      false,
      `Live poll MUST NOT unhide #slPausedSeriesBar while on view '${v}'`
    );

    if (["coinbase", "portfolio", "coinbase-charts", "coinbase-analytics"].includes(v)) {
      assert.equal(
        hud.getAttribute("data-view-scope"),
        "coinbase",
        `Sticky HUD must switch to data-view-scope='coinbase' on '${v}'`
      );
      assert.equal(
        apiBanner.classList.contains("hidden"),
        true,
        `Kalshi #apiBanner must stay hidden on Coinbase view '${v}'`
      );
    }
  }

  // 4) Switching back to En Vivo restores banner immediately when sl_paused_series is still non-empty
  sandbox.switchView("command");
  assert.equal(slBar.isEffectivelyVisible(), true, "Banner must re-appear when returning to En Vivo with paused series");
  assert.equal(hud.getAttribute("data-view-scope"), "kalshi");
});

test("V2.188.0: Version sync & Coinbase PAPER safety invariants remain intact", () => {
  const versionTxt = fs.readFileSync(path.join(process.cwd(), "version.txt"), "utf-8").trim();
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8"));
  const cfgJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "public", "kalshi-config-ganadora-btc-eth-24x7.json"), "utf-8")
  );
  assert.equal(versionTxt, "2.188.0");
  assert.equal(pkg.version, "2.188.0");
  assert.equal(CONFIG_BACKUP_APP_VERSION, "2.188.0");
  assert.equal(cfgJson.app_version, "2.188.0");

  // Safety guardrail: Coinbase default mode stays PAPER
  assert.equal(DEFAULT_COINBASE_USER_CONFIG.mode, "paper");
});
