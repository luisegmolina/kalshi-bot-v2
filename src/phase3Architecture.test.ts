import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import express from "express";
import { createGzipCompressionMiddleware } from "./httpCompression.js";
import {
  getEventLoopLagMetrics,
  getRuntimeHealthMetrics,
  registerHousekeepingHook,
  resetRuntimeMonitorForTest,
  runHousekeepingSweep,
  startRuntimeMonitor,
  stopRuntimeMonitor,
} from "./runtimeMonitor.js";
import { brtiStream } from "./brtiStream.js";
import { pruneMarketAnalyzerCaches } from "./marketAnalyzer.js";
import { app } from "../server.js";

function httpRequestRaw(
  server: http.Server,
  pathStr: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      reject(new Error("Invalid test server address"));
      return;
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port: addr.port,
        path: pathStr,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("createGzipCompressionMiddleware compresses large JSON/HTML with Vary header and skips small or SSE payloads", async () => {
  const testApp = express();
  testApp.use(createGzipCompressionMiddleware({ thresholdBytes: 1024, level: 5 }));

  const largePayload = { ok: true, items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: "kalshi-quant-pro-payload" })) };
  const largeHtml = `<!doctype html><html><body>${"<p>Kalshi Quant Pro</p>".repeat(120)}</body></html>`;
  testApp.get("/large", (_req, res) => res.json(largePayload));
  testApp.get("/html", (_req, res) => res.status(200).send(largeHtml));
  testApp.get("/small", (_req, res) => res.json({ ok: true }));
  testApp.get("/sse", (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.write("data: hello\n\n");
    res.end();
  });

  const srv = await new Promise<http.Server>((resolve) => {
    const s = testApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    // 1. Large JSON + Accept-Encoding: gzip -> compressed
    const gz = await httpRequestRaw(srv, "/large", { "Accept-Encoding": "gzip, deflate" });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.ok(String(gz.headers["content-type"] || "").includes("application/json"));
    assert.ok(String(gz.headers["vary"] || "").toLowerCase().includes("accept-encoding"));
    const inflated = JSON.parse(zlib.gunzipSync(gz.body).toString("utf8"));
    assert.equal(inflated.items.length, 120);
    assert.ok(gz.body.length < JSON.stringify(largePayload).length * 0.4, "gzip should reduce large JSON by >60%");

    // 1b. Large HTML + Accept-Encoding: gzip -> compressed AND preserves text/html (never application/octet-stream)
    const gzHtml = await httpRequestRaw(srv, "/html", { "Accept-Encoding": "gzip" });
    assert.equal(gzHtml.status, 200);
    assert.equal(gzHtml.headers["content-encoding"], "gzip");
    assert.ok(String(gzHtml.headers["content-type"] || "").startsWith("text/html"));
    assert.equal(zlib.gunzipSync(gzHtml.body).toString("utf8"), largeHtml);

    // 2. Large JSON without Accept-Encoding -> uncompressed
    const raw = await httpRequestRaw(srv, "/large", { "Accept-Encoding": "identity" });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers["content-encoding"], undefined);
    assert.equal(JSON.parse(raw.body.toString("utf8")).items.length, 120);

    // 3. Small JSON -> below threshold, uncompressed
    const small = await httpRequestRaw(srv, "/small", { "Accept-Encoding": "gzip" });
    assert.equal(small.status, 200);
    assert.equal(small.headers["content-encoding"], undefined);

    // 4. SSE stream -> never buffered or gzipped
    const sse = await httpRequestRaw(srv, "/sse", { "Accept-Encoding": "gzip" });
    assert.equal(sse.status, 200);
    assert.equal(sse.headers["content-encoding"], undefined);
    assert.equal(sse.body.toString("utf8"), "data: hello\n\n");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("runtimeMonitor tracks event-loop lag metrics and executes registered housekeeping hooks safely", () => {
  resetRuntimeMonitorForTest();
  let sweptCalls = 0;
  registerHousekeepingHook(() => {
    sweptCalls++;
    return 7;
  });
  registerHousekeepingHook(() => {
    throw new Error("simulated hook error must be isolated");
  });

  startRuntimeMonitor({ forceInTest: true, sweepIntervalMs: 60_000 });
  const lag = getEventLoopLagMetrics();
  assert.equal(lag.enabled, true);
  assert.ok(Number.isFinite(lag.p95_ms) && lag.p95_ms >= 0);

  const res = runHousekeepingSweep();
  assert.equal(sweptCalls, 1);
  assert.equal(res.pruned, 7);

  const health = getRuntimeHealthMetrics();
  assert.equal(health.housekeeping_sweeps, 1);
  assert.equal(health.last_sweep_pruned, 7);
  assert.ok(health.last_sweep_at !== null);

  stopRuntimeMonitor();
  assert.equal(getEventLoopLagMetrics().enabled, false);
  resetRuntimeMonitorForTest();
});

test("brtiStream.pruneStaleQuotes and pruneMarketAnalyzerCaches safely reclaim stale entries", () => {
  const oldMs = Date.now() - 30 * 60_000;
  brtiStream.recordExternalQuote("KXBTC15M", "coinbase", 95000, 95002, oldMs);
  const prunedQuotes = brtiStream.pruneStaleQuotes(Date.now(), 15 * 60_000);
  assert.ok(prunedQuotes >= 1);
  const prunedAnalyzer = pruneMarketAnalyzerCaches(Date.now());
  assert.ok(Number.isFinite(prunedAnalyzer) && prunedAnalyzer >= 0);
});

test("server /healthz exposes memory_mb and event_loop_lag_ms, and modular ML/telemetry routes enforce auth", async () => {
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const hz = await httpRequestRaw(srv, "/healthz");
    assert.equal(hz.status, 200);
    const body = JSON.parse(hz.body.toString("utf8"));
    assert.equal(body.ok, true);
    assert.ok(body.memory_mb && typeof body.memory_mb.rss === "number");
    assert.ok(body.event_loop_lag_ms && typeof body.event_loop_lag_ms.p95_ms === "number");

    // Modularized routes must remain mounted and reject unauthenticated requests with 401
    const mlUnauth = await httpRequestRaw(srv, "/api/ml/status");
    assert.equal(mlUnauth.status, 401);
    const teleUnauth = await httpRequestRaw(srv, "/api/admin/telemetry");
    assert.equal(teleUnauth.status, 401);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("QUIC/HTTP3 SSE hardening: /api/stream/chart?series=KXGBPUSD15M flushes immediate preamble and cleans up on abort", async () => {
  const { createUser, deleteUserCompletely } = await import("./database.js");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const testEmail = `sse_quic_${Date.now()}@test.local`;
  const testPass = "SseTestPass#2026!";
  const tmpUser = createUser(testEmail, testPass, "user", "pro", 30);
  assert.ok(tmpUser && tmpUser.id > 0);

  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const addr = srv.address();
    assert.ok(addr && typeof addr !== "string");

    // 1. Obtain real session cookie via POST /login
    const cookie = await new Promise<string>((resolve, reject) => {
      const payload = new URLSearchParams({ email: testEmail, password: testPass }).toString();
      const req = http.request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path: "/login",
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          const setCookie = res.headers["set-cookie"] || [];
          const sessionCookie = setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("kalshi_session="));
          if (!sessionCookie) reject(new Error(`Login did not return session cookie (status ${res.statusCode})`));
          else resolve(sessionCookie);
        }
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    });

    // 2. Connect to Forex REST-backed /api/stream/chart?series=KXGBPUSD15M and verify immediate SSE preamble
    const sseFirstChunk = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; firstChunk: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE stream did not flush immediate preamble within 1500ms")), 1500);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path: "/api/stream/chart?series=KXGBPUSD15M",
          method: "GET",
          headers: { Cookie: cookie, Accept: "text/event-stream" },
        },
        (res) => {
          let buf = "";
          res.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            if (buf.includes(": connected KXGBPUSD15M")) {
              clearTimeout(timer);
              const result = {
                status: res.statusCode || 0,
                headers: res.headers,
                firstChunk: buf,
              };
              req.destroy();
              resolve(result);
            }
          });
        }
      );
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
      req.end();
    });

    assert.equal(sseFirstChunk.status, 200);
    assert.ok(String(sseFirstChunk.headers["content-type"] || "").includes("text/event-stream"));
    assert.equal(sseFirstChunk.headers["x-accel-buffering"], "no");
    assert.ok(sseFirstChunk.firstChunk.includes("retry: 3000"), "SSE must emit retry directive immediately");
    assert.ok(sseFirstChunk.firstChunk.includes(": connected KXGBPUSD15M"), "SSE must flush immediate preamble bytes for QUIC/HTTP3");

    // 3. Verify client-side SSE rotation listener & QUIC circuit breaker exist in public/app-live.js
    const appLiveSrc = fs.readFileSync(path.join(process.cwd(), "public", "app-live.js"), "utf8");
    assert.ok(appLiveSrc.includes('es.addEventListener("rotate"'), "Client must handle graceful SSE rotation");
    assert.ok(appLiveSrc.includes("chartSseCooldownUntil"), "Client must have QUIC/SSE failure circuit breaker falling back to /api/spot-tick");
  } finally {
    deleteUserCompletely(tmpUser.id);
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

