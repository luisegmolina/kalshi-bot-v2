import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import {
  buildCoinbaseCdpJwt,
  CoinbaseClient,
  computeRealUsdBalanceSummary,
  maskCdpKeyName,
  parseAndValidateCdpEcdsaKey,
  type CoinbaseOrderIntentRecord,
  type CoinbaseOrderIntentStore,
} from "./coinbaseClient.js";
import { CoinbaseWsStream, type MinimalWebSocketLike } from "./coinbaseWs.js";
import { DEFAULT_CFM_PRODUCT_SPECS } from "./coinbaseBreakoutStrategy.js";

function generateTestEcdsaCredentials() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pem = privateKey.export({ type: "sec1", format: "pem" }).toString();
  return {
    keyName: "organizations/org-test-1234/apiKeys/key-abcd-9876",
    privateKeyPem: pem,
    publicKey,
  };
}

class MockSocketHarness implements MinimalWebSocketLike {
  readyState = 0; // CONNECTING
  sentFrames: any[] = [];
  listeners = new Map<string, Set<(ev: any) => void>>();

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data));
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", { code: 1000 });
  }

  addEventListener(type: string, listener: (ev: any) => void): void {
    let s = this.listeners.get(type);
    if (!s) {
      s = new Set();
      this.listeners.set(type, s);
    }
    s.add(listener);
  }

  removeEventListener(type: string, listener: (ev: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, ev: any = {}): void {
    for (const fn of Array.from(this.listeners.get(type) || [])) {
      fn(ev);
    }
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  simulateServerJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  simulateDrop(): void {
    this.readyState = 3;
    this.emit("close", { code: 1006 });
  }

  totalRegisteredListeners(): number {
    let total = 0;
    for (const s of this.listeners.values()) total += s.size;
    return total;
  }
}

test("F4 — Coinbase Connector: CDP ES256 P1363 JWT, Public/Auth REST Mock, Idempotency & WebSocket", async (t) => {
  const creds = generateTestEcdsaCredentials();

  await t.test("builds valid IEEE-P1363 ES256 JWT (64-byte r||s), strips query from uri, supports literal \\n PEM, and rejects Ed25519", () => {
    // Literal `\n` PEM support
    const literalNewlinePem = creds.privateKeyPem.replace(/\n/g, "\\n");
    const parsedKey = parseAndValidateCdpEcdsaKey(literalNewlinePem);
    assert.equal(parsedKey.asymmetricKeyType, "ec");

    const nowSec = 1_780_000_000;
    const jwt = buildCoinbaseCdpJwt({
      credentials: { keyName: creds.keyName, privateKeyPem: literalNewlinePem },
      method: "get",
      host: "api.coinbase.com",
      requestPath: "/api/v3/brokerage/orders/historical/batch?product_ids=BIP-20DEC30-CDE&limit=50",
      nowEpochSec: nowSec,
    });

    const parts = jwt.split(".");
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const sigBytes = Buffer.from(parts[2], "base64url");

    assert.equal(header.alg, "ES256");
    assert.equal(header.kid, creds.keyName);
    assert.equal(header.typ, "JWT");
    assert.equal(header.nonce.length, 32);

    assert.equal(payload.sub, creds.keyName);
    assert.equal(payload.iss, "cdp");
    assert.equal(payload.nbf, nowSec);
    assert.equal(payload.exp, nowSec + 120);
    // CRITICAL: `uri` must exclude `?product_ids=...` query string!
    assert.equal(payload.uri, "GET api.coinbase.com/api/v3/brokerage/orders/historical/batch");

    // CRITICAL: IEEE-P1363 ECDSA P-256 signature is ALWAYS exact 64 bytes (r || s), NOT ASN.1 DER (~70–72 bytes)
    assert.equal(sigBytes.length, 64);
    const verified = crypto.verify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
      { key: creds.publicKey, dsaEncoding: "ieee-p1363" },
      sigBytes
    );
    assert.equal(verified, true);

    assert.equal(maskCdpKeyName(creds.keyName), "…/apiKeys/key-…9876");

    // Reject Ed25519 keys explicitly
    const edPair = crypto.generateKeyPairSync("ed25519");
    const edPem = edPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    assert.throws(() => parseAndValidateCdpEcdsaKey(edPem), /ECDSA.*Ed25519/i);
  });

  await t.test("CoinbaseClient handles clock offset, product discovery, 4h resampling, spot_proxy basis, 429 backoff, key_permissions, and timeout reconciliation", async () => {
    let allowTransferPerm = false;
    let rateLimitNextBookCall = true;
    let simulateTimeoutOnNextOrderPost = false;
    let totalOrderPostsReceived = 0;
    const seenNonces = new Set<string>();
    const serverOrdersByClientOid = new Map<string, { order_id: string; client_order_id: string; product_id: string; side: string; status: string }>();

    const serverClockOffsetSec = 65; // Simulate +65s clock offset that would break uncompensated JWTs!

    const mockServer = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host}`);
      const pathname = urlObj.pathname;

      const verifyAuthJwt = (): boolean => {
        const auth = String(req.headers.authorization || "");
        if (!auth.startsWith("Bearer ")) return false;
        const token = auth.slice(7);
        const [hB64, pB64, sB64] = token.split(".");
        const hdr = JSON.parse(Buffer.from(hB64, "base64url").toString("utf8"));
        const pld = JSON.parse(Buffer.from(pB64, "base64url").toString("utf8"));
        const sig = Buffer.from(sB64, "base64url");
        if (sig.length !== 64) return false;
        if (seenNonces.has(hdr.nonce)) return false; // Must be a fresh JWT per request!
        seenNonces.add(hdr.nonce);
        const expectedUri = `${req.method} ${req.headers.host}${pathname}`;
        if (pld.uri !== expectedUri) return false;
        const serverNow = Math.floor(Date.now() / 1000) + serverClockOffsetSec;
        if (pld.nbf > serverNow + 5 || pld.exp < serverNow) return false;
        return crypto.verify(
          "sha256",
          Buffer.from(`${hB64}.${pB64}`, "utf8"),
          { key: creds.publicKey, dsaEncoding: "ieee-p1363" },
          sig
        );
      };

      if (pathname === "/api/v3/brokerage/time") {
        const serverMs = Date.now() + serverClockOffsetSec * 1000;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            iso: new Date(serverMs).toISOString(),
            epochSeconds: Math.floor(serverMs / 1000),
            epochMillis: serverMs,
          })
        );
        return;
      }

      if (pathname === "/api/v3/brokerage/market/products") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            products: [
              {
                product_id: "BIP-20DEC30-CDE",
                display_name: "BTC Perp",
                quote_increment: "0.01",
                price_increment: "5",
                base_increment: "1",
                base_min_size: "1",
                volume_24h: "25000",
                future_product_details: {
                  contract_root_unit: "BTC",
                  contract_size: "0.01",
                  intraday_margin_rate: { long_margin_rate: "0.1" },
                  overnight_margin_rate: { long_margin_rate: "0.21025", short_margin_rate: "0.256625" },
                  perpetual_details: { open_interest: "9000", funding_rate: "" },
                },
              },
              {
                product_id: "ETP-20DEC30-CDE",
                display_name: "ETH Perp",
                quote_increment: "0.01",
                price_increment: "0.5",
                base_increment: "1",
                base_min_size: "1",
                volume_24h: "18000",
                future_product_details: {
                  contract_root_unit: "ETH",
                  contract_size: "0.1",
                  intraday_margin_rate: { long_margin_rate: "0.1" },
                  overnight_margin_rate: { long_margin_rate: "0.24125", short_margin_rate: "0.303625" },
                  perpetual_details: { open_interest: "7500", funding_rate: "0.000015" },
                },
              },
            ],
          })
        );
        return;
      }

      if (pathname.endsWith("/candles")) {
        const start = Number(urlObj.searchParams.get("start"));
        const end = Number(urlObj.searchParams.get("end"));
        const gran = urlObj.searchParams.get("granularity");
        const step = gran === "ONE_HOUR" ? 3600 : 900;
        const isSpotProxy = pathname.includes("ETH-USD");
        const isShortPerp = pathname.includes("ETP-20DEC30-CDE");

        const candles: any[] = [];
        for (let ts = start; ts <= end; ts += step) {
          // Simulate ETP perp missing the first half of history so spot_proxy fallback + basis overlap triggers!
          if (isShortPerp && ts < start + (end - start) * 0.6 && urlObj.searchParams.get("start") === String(start)) {
            if (ts < Date.UTC(2026, 4, 15) / 1000) continue;
          }
          const basePx = isSpotProxy ? 2000 : 2002; // +10 bps perp basis on overlap
          candles.push({
            start: String(ts),
            open: String(basePx),
            high: String(basePx + 10),
            low: String(basePx - 10),
            close: String(basePx + 2),
            volume: "150",
          });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ candles }));
        return;
      }

      if (pathname === "/api/v3/brokerage/market/product_book") {
        if (rateLimitNextBookCall) {
          rateLimitNextBookCall = false;
          res.writeHead(429, { "Retry-After": "0.05", "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "rate limit" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            pricebook: {
              product_id: "BIP-20DEC30-CDE",
              bids: [{ price: "70000", size: "15" }],
              asks: [{ price: "70005", size: "10" }],
              time: new Date().toISOString(),
            },
          })
        );
        return;
      }

      // Authenticated endpoints below
      if (!verifyAuthJwt()) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Unauthorized invalid JWT" }));
        return;
      }

      if (pathname === "/api/v3/brokerage/key_permissions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            can_view: true,
            can_trade: true,
            can_transfer: allowTransferPerm,
            portfolio_uuid: "port-123",
            portfolio_type: "DEFAULT",
          })
        );
        return;
      }

      if (pathname === "/api/v3/brokerage/accounts") {
        const cursor = urlObj.searchParams.get("cursor");
        if (!cursor) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              has_next: true,
              cursor: "page-2",
              accounts: [
                {
                  uuid: "acc-usd-principal",
                  name: "Cash (USD)",
                  currency: "USD",
                  available_balance: { value: "162.45", currency: "USD" },
                  hold: { value: "35.00", currency: "USD" },
                  retail_portfolio_id: "port-123",
                  type: "ACCOUNT_TYPE_FIAT",
                  default: true,
                  ready: true,
                },
                {
                  uuid: "acc-usdc-ignore",
                  name: "USDC",
                  currency: "USDC",
                  available_balance: { value: "500.00", currency: "USDC" },
                  hold: { value: "0", currency: "USDC" },
                  retail_portfolio_id: "port-123",
                  type: "ACCOUNT_TYPE_CRYPTO",
                  ready: true,
                },
                {
                  uuid: "acc-usd-other-portfolio",
                  name: "Secondary Portfolio USD",
                  currency: "USD",
                  available_balance: { value: "9999.00", currency: "USD" },
                  hold: { value: "0", currency: "USD" },
                  retail_portfolio_id: "port-other-999",
                  type: "ACCOUNT_TYPE_FIAT",
                  ready: true,
                },
              ],
            })
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            has_next: false,
            cursor: "",
            accounts: [
              {
                uuid: "acc-btc-ignore",
                name: "BTC",
                currency: "BTC",
                available_balance: { value: "0.25", currency: "BTC" },
                hold: { value: "0", currency: "BTC" },
                retail_portfolio_id: "port-123",
                type: "ACCOUNT_TYPE_CRYPTO",
                ready: true,
              },
            ],
          })
        );
        return;
      }

      if (pathname === "/api/v3/brokerage/cfm/balance_summary") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            balance_summary: {
              total_usd_balance: { value: "180.00" },
              available_margin: { value: "110.00" },
              initial_margin: { value: "70.00" },
            },
          })
        );
        return;
      }

      if (pathname === "/api/v3/brokerage/orders/historical/batch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ orders: Array.from(serverOrdersByClientOid.values()) }));
        return;
      }

      if (pathname === "/api/v3/brokerage/orders" && req.method === "POST") {
        totalOrderPostsReceived++;
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const coid = String(body.client_order_id);
        const oid = `exch-ord-${totalOrderPostsReceived}`;
        serverOrdersByClientOid.set(coid, {
          order_id: oid,
          client_order_id: coid,
          product_id: String(body.product_id),
          side: String(body.side),
          status: "OPEN",
        });

        if (simulateTimeoutOnNextOrderPost) {
          simulateTimeoutOnNextOrderPost = false;
          // Hold response longer than client timeout (`requestTimeoutMs: 180ms`) AFTER recording order on exchange!
          await new Promise((r) => setTimeout(r, 350));
          res.destroy();
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            success_response: {
              order_id: oid,
              product_id: body.product_id,
              side: body.side,
              client_order_id: coid,
            },
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const savedIntents: CoinbaseOrderIntentRecord[] = [];
      const intentMap = new Map<string, CoinbaseOrderIntentRecord>();
      const intentStore: CoinbaseOrderIntentStore = {
        saveIntent: (rec) => {
          savedIntents.push({ ...rec });
          intentMap.set(rec.clientOrderId, { ...rec });
        },
        getIntent: (id) => intentMap.get(id) || null,
      };

      const client = new CoinbaseClient({
        baseUrl,
        credentials: { keyName: creds.keyName, privateKeyPem: creds.privateKeyPem },
        userId: 1,
        requestTimeoutMs: 180,
        publicRatePerSec: 100,
        privateRatePerSec: 100,
        intentStore,
      });

      // 1. Product discovery picks authoritative `price_increment` ($5 BTC, $0.50 ETH) instead of `quote_increment` ($0.01)
      const specs = await client.resolveCfmNanoPerpProducts();
      assert.equal(specs.BTC.productId, "BIP-20DEC30-CDE");
      assert.equal(specs.BTC.priceIncrement, 5);
      assert.equal(specs.ETH.priceIncrement, 0.5);

      // 2. 429 Retry-After handling on L2 book
      const book = await client.getPublicProductBook("BIP-20DEC30-CDE");
      assert.equal(book.bestBid, 70_000);
      assert.equal(book.bestAsk, 70_005);
      assert.ok(book.obi > 0); // 15 bid vs 10 ask

      // 3. Paginated >300 candles + 4h UTC resampling (incomplete bucket discarded) + spot_proxy fallback with basis overlap
      const tStart = Date.UTC(2026, 4, 1, 0, 0, 0) / 1000;
      const tEnd = Date.UTC(2026, 4, 20, 2, 0, 0) / 1000; // ends at 02:00 UTC -> 00:00..04:00 bucket is incomplete!
      const eth4h = await client.fetchAssetCandlesWithMetadata({
        asset: "ETH",
        granularity: "FOUR_HOUR",
        startSec: tStart,
        endSec: tEnd,
        productSpec: specs.ETH,
        useCache: false,
      });
      assert.equal(eth4h.dataSource, "spot_proxy");
      assert.ok(eth4h.basisOverlap && eth4h.basisOverlap.overlapBars > 10);
      // Last 4h bar must open at 20:00 UTC of May 19 (closed at 00:00 UTC May 20), NEVER the incomplete 00:00..02:00 UTC bucket!
      const last4h = eth4h.candles[eth4h.candles.length - 1];
      assert.equal(last4h.ts + 14_400, Date.UTC(2026, 4, 20, 0, 0, 0) / 1000);

      // 4. `verifyKeyPermissionsForLive` blocks `can_transfer=true` and passes when `can_transfer=false`
      allowTransferPerm = true;
      const blockedPerm = await client.verifyKeyPermissionsForLive();
      assert.equal(blockedPerm.ok, false);
      assert.match(blockedPerm.error || "", /can_transfer=true/i);

      allowTransferPerm = false;
      const okPerm = await client.verifyKeyPermissionsForLive();
      assert.equal(okPerm.ok, true);

      // 5. Write-ahead `client_order_id` + reconciliation after HTTP timeout WITHOUT duplicating order!
      simulateTimeoutOnNextOrderPost = true;
      const coid = "s2-u1-btc-postonly-timeout-test";
      const orderRes = await client.placePostOnlyLimitOrder({
        clientOrderId: coid,
        product: specs.BTC,
        side: "BUY",
        contracts: 2,
        limitPrice: 69_998.4, // rounds down to $69,995 ($5 tick)
      });
      assert.equal(orderRes.success, true);
      assert.equal(orderRes.reconciledAfterTimeout, true);
      assert.equal(orderRes.orderId, "exch-ord-1");
      assert.equal(totalOrderPostsReceived, 1);
      // Verify write-ahead `PENDING_SEND` was saved BEFORE `RECONCILED_AFTER_TIMEOUT`
      assert.equal(savedIntents[0].status, "PENDING_SEND");
      assert.equal(intentMap.get(coid)?.status, "RECONCILED_AFTER_TIMEOUT");

      // Calling again with the same `clientOrderId` returns idempotently with ZERO additional network POSTs!
      const retryRes = await client.placePostOnlyLimitOrder({
        clientOrderId: coid,
        product: specs.BTC,
        side: "BUY",
        contracts: 2,
        limitPrice: 69_995,
      });
      assert.equal(retryRes.success, true);
      assert.equal(totalOrderPostsReceived, 1);

      // 6. Real Principal USD available_balance excludes holds, non-USD (USDC/BTC), and non-Principal portfolios
      const bal = await client.getRealUsdBalanceSummary();
      assert.equal(bal.accountsAvailableUsd, 162.45);
      assert.equal(bal.accountsHoldUsd, 35);
      assert.equal(bal.cfmAvailableMarginUsd, 110);
      assert.equal(bal.cfmTotalUsdBalance, 180);
      assert.equal(bal.effectiveAvailableUsd, 162.45);
      assert.equal(bal.portfolioUuid, "port-123");
      assert.equal(bal.source, "accounts_available");

      // Pure helper check: when spot USD is $0 and user moved collateral to CFM futures margin ($140), uses CFM margin
      const cfmOnly = computeRealUsdBalanceSummary({
        accounts: [
          {
            uuid: "u1",
            name: "USD",
            currency: "USD",
            availableBalance: 0,
            holdBalance: 20,
            retailPortfolioId: "port-123",
            type: "ACCOUNT_TYPE_FIAT",
            isDefault: true,
            ready: true,
          },
        ],
        keyPermissions: { portfolioUuid: "port-123", portfolioType: "DEFAULT" },
        cfmSummary: { availableMarginUsd: 140, totalUsdBalance: 200 },
      });
      assert.equal(cfmOnly.accountsAvailableUsd, 0);
      assert.equal(cfmOnly.effectiveAvailableUsd, 140);
      assert.equal(cfmOnly.source, "cfm_margin");

      assert.equal(bal.usdcAvailableUsd, 500);
      assert.equal(bal.matchedPortfolioFallback, false);

      // Portfolio UUID mismatch fallback when CDP key reports a different UUID than account.retail_portfolio_id
      const mismatchFallback = computeRealUsdBalanceSummary({
        accounts: [
          {
            uuid: "acc-usd-1",
            name: "Cash (USD)",
            currency: "USD",
            availableBalance: 162.45,
            holdBalance: 0,
            retailPortfolioId: "port-legacy-abc",
            type: "ACCOUNT_TYPE_FIAT",
            isDefault: true,
            ready: true,
          },
        ],
        keyPermissions: { portfolioUuid: "port-new-xyz", portfolioType: "DEFAULT", canView: true },
        cfmSummary: null,
      });
      assert.equal(mismatchFallback.matchedPortfolioFallback, true);
      assert.equal(mismatchFallback.effectiveAvailableUsd, 162.45);
      assert.equal(mismatchFallback.source, "accounts_available");

      // Portfolio breakdown spot USD fallback when /accounts returns 0 USD
      const pfSpotFallback = computeRealUsdBalanceSummary({
        accounts: [],
        keyPermissions: { portfolioUuid: "port-123", portfolioType: "DEFAULT", canView: true },
        cfmSummary: null,
        portfolioSpotUsdAvailable: 162.45,
      });
      assert.equal(pfSpotFallback.accountsAvailableUsd, 0);
      assert.equal(pfSpotFallback.portfolioSpotUsdAvailable, 162.45);
      assert.equal(pfSpotFallback.effectiveAvailableUsd, 162.45);
      assert.equal(pfSpotFallback.source, "portfolio_spot");
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  await t.test("CoinbaseWsStream handles L2 snapshot/updates, sequence gaps, fresh JWT per reconnect, STALE detection, and zero listener/timer leaks", async () => {
    const sockets: MockSocketHarness[] = [];
    const gaps: Array<[number, number]> = [];

    const stream = new CoinbaseWsStream({
      wsUrl: "ws://127.0.0.1:19999",
      productIds: [DEFAULT_CFM_PRODUCT_SPECS.BTC.productId],
      credentials: { keyName: creds.keyName, privateKeyPem: creds.privateKeyPem },
      staleThresholdMs: 5_000,
      heartbeatTimeoutMs: 10_000,
      baseReconnectDelayMs: 40,
      maxReconnectDelayMs: 120,
      webSocketFactory: () => {
        const s = new MockSocketHarness();
        sockets.push(s);
        return s;
      },
      onSequenceGap: (exp, got) => gaps.push([exp, got]),
    });

    stream.start();
    assert.equal(sockets.length, 1);
    const ws1 = sockets[0];
    ws1.simulateOpen();

    // Subscribed immediately on open to heartbeats, ticker, level2 with fresh JWTs
    assert.equal(ws1.sentFrames.length, 3);
    assert.deepEqual(
      ws1.sentFrames.map((f) => f.channel),
      ["heartbeats", "ticker", "level2"]
    );
    const firstJwt = ws1.sentFrames[2].jwt;
    assert.ok(typeof firstJwt === "string" && firstJwt.startsWith("eyJ"));

    // Send L2 snapshot (seq 1) + L2 update (seq 2) deleting old ask & inserting tighter ask
    const pid = DEFAULT_CFM_PRODUCT_SPECS.BTC.productId;
    ws1.simulateServerJson({
      channel: "l2_data",
      sequence_num: 1,
      events: [
        {
          type: "snapshot",
          product_id: pid,
          updates: [
            { side: "bid", price_level: "70000", new_quantity: "8" },
            { side: "offer", price_level: "70010", new_quantity: "5" },
          ],
        },
      ],
    });
    ws1.simulateServerJson({
      channel: "l2_data",
      sequence_num: 2,
      events: [
        {
          type: "update",
          product_id: pid,
          updates: [
            { side: "offer", price_level: "70010", new_quantity: "0" },
            { side: "offer", price_level: "70005", new_quantity: "12" },
          ],
        },
      ],
    });

    const liveBook = stream.getLiveBook(pid);
    assert.equal(liveBook.stale, false);
    assert.equal(liveBook.summary?.bestBid, 70_000);
    assert.equal(liveBook.summary?.bestAsk, 70_005);

    // STALE check: 6 seconds later (> 5,000ms threshold) -> marked STALE!
    const staleCheck = stream.getLiveBook(pid, Date.now() + 6_000);
    assert.equal(staleCheck.stale, true);
    assert.equal(staleCheck.summary, null);

    // Sequence gap (seq 2 -> seq 7) invalidates book and sends unsubscribe + subscribe on level2!
    ws1.simulateServerJson({
      channel: "l2_data",
      sequence_num: 7,
      events: [{ type: "update", product_id: pid, updates: [] }],
    });
    assert.deepEqual(gaps, [[3, 7]]);
    assert.equal(ws1.sentFrames[ws1.sentFrames.length - 2].type, "unsubscribe");
    assert.equal(ws1.sentFrames[ws1.sentFrames.length - 1].type, "subscribe");
    assert.equal(stream.getLiveBook(pid).stale, true); // stale until new snapshot arrives!

    // Simulate drop -> reconnects with a brand-new JWT
    ws1.simulateDrop();
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(sockets.length, 2);
    const ws2 = sockets[1];
    ws2.simulateOpen();
    const reconnectJwt = ws2.sentFrames[2].jwt;
    assert.notEqual(reconnectJwt, firstJwt);

    // Clean shutdown leaves 0 listeners and 0 timers!
    stream.close();
    const diag = stream.getDiagnostics();
    assert.equal(diag.connected, false);
    assert.equal(diag.activeListenerCount, 0);
    assert.equal(diag.hasReconnectTimer, false);
    assert.equal(diag.hasWatchdogTimer, false);
    assert.equal(ws1.totalRegisteredListeners(), 0);
    assert.equal(ws2.totalRegisteredListeners(), 0);
  });
});
