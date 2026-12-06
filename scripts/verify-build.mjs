import fs from "fs";
import path from "path";
import vm from "vm";

const ROOT = process.cwd();
const CRITICAL_FILES = [
  "templates/index.html",
  "templates/partials/crypto-portfolio.html",
  "public/app-core.js",
  "public/app-live.js",
  "public/app-crypto-portfolio.js",
  "public/app-coinbase-pro-charts.js",
  "server.ts",
];

for (const rel of CRITICAL_FILES) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`[verify-build] Missing critical file: ${rel}`);
  }
  const content = fs.readFileSync(full, "utf8");
  if (content.includes("... [truncated for diff preview]")) {
    throw new Error(`[verify-build] FATAL: Diff-preview truncation marker detected in ${rel}!`);
  }
}

const html = fs.readFileSync(path.join(ROOT, "templates/index.html"), "utf8");
if (!html.trimEnd().endsWith("</html>")) {
  throw new Error("[verify-build] FATAL: templates/index.html does not end with </html> (truncated file)!");
}

// Verify every <input type="password"> across templates is enclosed inside a <form>
for (const rel of ["templates/index.html", "templates/partials/crypto-portfolio.html"]) {
  const tpl = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const pwRegex = /<input\b[^>]*\btype=["']password["'][^>]*>/gi;
  let match;
  while ((match = pwRegex.exec(tpl)) !== null) {
    const prefix = tpl.slice(0, match.index);
    const openForms = (prefix.match(/<form\b/gi) || []).length;
    const closeForms = (prefix.match(/<\/form\s*>/gi) || []).length;
    if (openForms <= closeForms) {
      throw new Error(
        `[verify-build] FATAL: Password input is not contained in a <form> in ${rel}: ${match[0]}`
      );
    }
  }
}

const appCore = fs.readFileSync(path.join(ROOT, "public/app-core.js"), "utf8");
const appLive = fs.readFileSync(path.join(ROOT, "public/app-live.js"), "utf8");
const appPro = fs.readFileSync(path.join(ROOT, "public/app-pro.js"), "utf8");
const appCrypto = fs.readFileSync(path.join(ROOT, "public/app-crypto-portfolio.js"), "utf8");
const appCbProCharts = fs.readFileSync(path.join(ROOT, "public/app-coinbase-pro-charts.js"), "utf8");

new vm.Script(appCore, { filename: "public/app-core.js" });
new vm.Script(appLive, { filename: "public/app-live.js" });
new vm.Script(appPro, { filename: "public/app-pro.js" });
new vm.Script(appCrypto, { filename: "public/app-crypto-portfolio.js" });
new vm.Script(appCbProCharts, { filename: "public/app-coinbase-pro-charts.js" });
new vm.Script(`${appCore}\n${appLive}\n${appPro}\n${appCrypto}\n${appCbProCharts}`, { filename: "combined-client-bundle.js" });

for (const fnName of [
  "function canRunBackgroundNetPoll(",
  "function renderCompoundPlannerUi(",
  "function renderFilteredLogs(",
  "function updateCredentialsUi(",
  "function renderOpenPositions(",
  "async function fastCopilotLoop(",
]) {
  if (!appCore.includes(fnName) && !appLive.includes(fnName)) {
    throw new Error(`[verify-build] FATAL: Expected client function missing: ${fnName}`);
  }
}

console.log("[verify-build] UI HTML + app-core.js + app-live.js AST & integrity verified OK.");
