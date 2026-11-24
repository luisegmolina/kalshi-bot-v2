import crypto from "crypto";

export const DEMO_BASE_URL = "https://demo-api.kalshi.co";
export const LIVE_BASE_URL = "https://external-api.kalshi.com";

export class KalshiClient {
  apiKeyId: string;
  baseUrl: string;
  privateKey: crypto.KeyObject | null = null;
  keyType: "rsa" | "ed25519" | null = null;

  constructor(apiKeyId: string, privateKeyPem: string, mode = "demo") {
    this.apiKeyId = (apiKeyId || "").trim();
    this.baseUrl = mode === "demo" ? DEMO_BASE_URL : LIVE_BASE_URL;

    if (privateKeyPem && privateKeyPem.trim()) {
      this.privateKey = crypto.createPrivateKey({
        key: privateKeyPem.trim(),
        format: "pem",
      });
      const asymType = this.privateKey.asymmetricKeyType;
      if (asymType === "rsa" || asymType === "rsa-pss") {
        this.keyType = "rsa";
      } else if (asymType === "ed25519") {
        this.keyType = "ed25519";
      } else {
        throw new Error("Tipo de clave privada no soportado (usa RSA o Ed25519).");
      }
    }
  }

  private signHeaders(method: string, path: string): Record<string, string> {
    if (!this.apiKeyId || !this.privateKey || !this.keyType) {
      throw new Error("Faltan API Key ID o Private Key PEM en la configuración.");
    }
    const timestampMs = String(Date.now());
    const pathNoQuery = path.split("?")[0];
    const message = Buffer.from(`${timestampMs}${method.toUpperCase()}${pathNoQuery}`, "utf8");

    let signature: Buffer;
    if (this.keyType === "rsa") {
      signature = crypto.sign("sha256", message, {
        key: this.privateKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
      });
    } else {
      signature = crypto.sign(null, message, this.privateKey);
    }

    return {
      "KALSHI-ACCESS-KEY": this.apiKeyId,
      "KALSHI-ACCESS-TIMESTAMP": timestampMs,
      "KALSHI-ACCESS-SIGNATURE": signature.toString("base64"),
      "Content-Type": "application/json",
    };
  }

  async close(): Promise<void> {
    // No-op with native fetch
  }

  static parseOrderbookSummary(rawOb: any, topN = 3) {
    const obData = rawOb?.orderbook || rawOb?.orderbook_fp || rawOb || {};
    const rawYes = obData.yes || obData.yes_dollars || [];
    const rawNo = obData.no || obData.no_dollars || [];

    const parseSide = (arr: any[]): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      for (const item of arr) {
        if (Array.isArray(item) && item.length >= 2) {
          const p = Number(item[0]);
          const q = Math.trunc(Number(item[1]));
          if (q > 0 && Number.isFinite(p)) {
            const pc = p <= 1.0 ? Math.round(p * 100) : Math.round(p);
            if (pc >= 1 && pc <= 99) {
              out.push([pc, q]);
            }
          }
        }
      }
      out.sort((a, b) => b[0] - a[0]);
      return out.slice(0, topN);
    };

    const yesLv = parseSide(rawYes);
    const noLv = parseSide(rawNo);
    const yesBid = yesLv.length ? yesLv[0][0] : null;
    const noBid = noLv.length ? noLv[0][0] : null;

    return {
      yes_levels: yesLv,
      no_levels: noLv,
      yes_bid: yesBid,
      no_bid: noBid,
      yes_ask: noBid !== null ? 100 - noBid : null,
      no_ask: yesBid !== null ? 100 - yesBid : null,
    };
  }

  async request(method: string, path: string, jsonBody?: any): Promise<any> {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; attempt < 4; attempt++) {
      const headers = this.signHeaders(method, path);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let resp: Response;
      try {
        resp = await fetch(url, {
          method,
          headers,
          body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const txt = await resp.text();
      if (resp.status === 429) {
        if (attempt >= 3) {
          throw new Error(`Kalshi HTTP 429: ${txt}`);
        }
        const retryAfter = resp.headers.get("Retry-After");
        let wait = 1.0 * Math.pow(2, attempt);
        if (retryAfter && Number.isFinite(Number(retryAfter))) {
          wait = Number(retryAfter);
        }
        await new Promise((r) => setTimeout(r, Math.min(wait, 10) * 1000));
        continue;
      }
      if (resp.status >= 400) {
        throw new Error(`Kalshi HTTP ${resp.status}: ${txt}`);
      }
      return txt ? JSON.parse(txt) : {};
    }
    throw new Error("Kalshi HTTP 429: too many requests");
  }

  async getBalance(): Promise<number> {
    const data = await this.request("GET", "/trade-api/v2/portfolio/balance");
    return Number(((data?.balance || 0) / 100.0).toFixed(2));
  }

  async getOpenMarkets(seriesTicker: string): Promise<any[]> {
    const qs = new URLSearchParams({
      series_ticker: seriesTicker,
      status: "open",
      limit: "100",
    }).toString();
    const data = await this.request("GET", `/trade-api/v2/markets?${qs}`);
    return data?.markets || [];
  }

  async getMarket(ticker: string): Promise<any> {
    const data = await this.request("GET", `/trade-api/v2/markets/${ticker}`);
    return data?.market || data;
  }

  async getOrderbook(ticker: string, depth = 5): Promise<any> {
    try {
      const data = await this.request("GET", `/trade-api/v2/markets/${ticker}/orderbook?depth=${depth}`);
      return data?.orderbook || data;
    } catch {
      return {};
    }
  }

  async placeLimitOrder(ticker: string, side: string, count: number, priceCents: number): Promise<any> {
    const clientOrderId = crypto.randomUUID();
    if (!["yes", "no"].includes(side) || priceCents < 1 || priceCents > 99 || count < 1) {
      throw new Error("Parámetros de orden de compra inválidos.");
    }
    const execCents = Math.max(1, Math.min(99, Math.trunc(priceCents)));
    const bookSide = side === "yes" ? "bid" : "ask";
    const priceDollars = side === "yes" ? (execCents / 100).toFixed(4) : ((100 - execCents) / 100).toFixed(4);

    const payload = {
      ticker,
      side: bookSide,
      count: `${Math.trunc(count).toFixed(2)}`,
      price: priceDollars,
      time_in_force: "immediate_or_cancel",
      self_trade_prevention_type: "taker_at_cross",
      client_order_id: clientOrderId,
    };

    const res = await this.request("POST", "/trade-api/v2/portfolio/events/orders", payload);
    return { client_order_id: clientOrderId, response: res };
  }

  async sellPosition(ticker: string, side: string, count: number, bidCents: number, slippageCents = 0): Promise<any> {
    const clientOrderId = crypto.randomUUID();
    if (!["yes", "no"].includes(side) || bidCents < 1 || bidCents > 99 || count < 1) {
      throw new Error("Parámetros de orden de venta inválidos.");
    }
    const execCents = Math.max(1, Math.min(99, Math.trunc(bidCents) - Math.max(0, Math.trunc(slippageCents || 0))));
    const bookSide = side === "yes" ? "ask" : "bid";
    const priceDollars = side === "yes" ? (execCents / 100).toFixed(4) : ((100 - execCents) / 100).toFixed(4);

    const payload = {
      ticker,
      side: bookSide,
      count: `${Math.trunc(count).toFixed(2)}`,
      price: priceDollars,
      time_in_force: "immediate_or_cancel",
      self_trade_prevention_type: "taker_at_cross",
      reduce_only: true,
      client_order_id: clientOrderId,
    };

    const res = await this.request("POST", "/trade-api/v2/portfolio/events/orders", payload);
    return { client_order_id: clientOrderId, response: res };
  }

  async placeRestingSellOrder(ticker: string, side: string, count: number, priceCents: number): Promise<any> {
    if (!["yes", "no"].includes(side) || priceCents < 1 || priceCents > 99 || count < 1) {
      throw new Error("Parámetros de orden TP inválidos.");
    }
    const clientOrderId = crypto.randomUUID();
    const execCents = Math.max(1, Math.min(99, Math.trunc(priceCents)));
    const bookSide = side === "yes" ? "ask" : "bid";
    const priceDollars = side === "yes" ? (execCents / 100).toFixed(4) : ((100 - execCents) / 100).toFixed(4);

    const payload = {
      ticker,
      side: bookSide,
      count: `${Math.trunc(count).toFixed(2)}`,
      price: priceDollars,
      time_in_force: "good_till_canceled",
      self_trade_prevention_type: "taker_at_cross",
      client_order_id: clientOrderId,
    };

    const res = await this.request("POST", "/trade-api/v2/portfolio/events/orders", payload);
    const orderObj = res?.order || res || {};
    return {
      client_order_id: clientOrderId,
      order_id: orderObj.order_id,
      response: res,
    };
  }

  async placeRestingBuyOrder(ticker: string, side: string, count: number, priceCents: number): Promise<any> {
    if (!["yes", "no"].includes(side) || priceCents < 1 || priceCents > 99 || count < 1) {
      throw new Error("Parámetros de orden Maker inválidos.");
    }
    const clientOrderId = crypto.randomUUID();
    const execCents = Math.max(1, Math.min(99, Math.trunc(priceCents)));
    const bookSide = side === "yes" ? "bid" : "ask";
    const priceDollars = side === "yes" ? (execCents / 100).toFixed(4) : ((100 - execCents) / 100).toFixed(4);

    const payload = {
      ticker,
      side: bookSide,
      count: `${Math.trunc(count).toFixed(2)}`,
      price: priceDollars,
      time_in_force: "good_till_canceled",
      self_trade_prevention_type: "taker_at_cross",
      client_order_id: clientOrderId,
    };

    const res = await this.request("POST", "/trade-api/v2/portfolio/events/orders", payload);
    const orderObj = res?.order || res || {};
    return {
      client_order_id: clientOrderId,
      order_id: orderObj.order_id,
      response: res,
    };
  }

  async getPositionCount(ticker: string): Promise<number | null> {
    try {
      const data = await this.request("GET", `/trade-api/v2/portfolio/positions?ticker=${encodeURIComponent(ticker)}`);
      const positions = data?.market_positions || data?.positions || [];
      for (const p of positions) {
        if (p.ticker === ticker) {
          const raw = p.position !== undefined && p.position !== null ? p.position : p.position_fp ?? 0;
          const val = Math.abs(Number(raw || 0));
          return val < 0.99 ? 0 : Math.trunc(val);
        }
      }
      return 0;
    } catch {
      return null;
    }
  }

  async getOpenPositions(seriesTicker = ""): Promise<Array<{ ticker: string; side: "yes" | "no"; contracts: number; entry_cents: number }> | null> {
    try {
      const data = await this.request("GET", "/trade-api/v2/portfolio/positions?limit=100");
      const positions = data?.market_positions || data?.positions || [];
      const out: Array<{ ticker: string; side: "yes" | "no"; contracts: number; entry_cents: number }> = [];
      const seriesUp = (seriesTicker || "").trim().toUpperCase();
      for (const p of positions) {
        const tk = String(p.ticker || "");
        if (seriesUp && !tk.toUpperCase().startsWith(seriesUp)) continue;
        const rawPos = p.position !== undefined && p.position !== null ? p.position : p.position_fp ?? 0;
        const posFloat = Number(rawPos || 0);
        if (Math.abs(posFloat) < 0.99) continue;
        const side: "yes" | "no" = posFloat > 0 ? "yes" : "no";
        const cntFloat = Math.abs(posFloat);
        const cnt = Math.trunc(cntFloat);
        let entryCents = 50;
        if (p.market_exposure !== undefined && p.market_exposure !== null) {
          entryCents = Math.max(1, Math.min(99, Math.round(Math.abs(Number(p.market_exposure)) / Math.max(0.01, cntFloat))));
        } else if (p.market_exposure_dollars !== undefined && p.market_exposure_dollars !== null) {
          entryCents = Math.max(
            1,
            Math.min(99, Math.round((Math.abs(Number(p.market_exposure_dollars)) * 100) / Math.max(0.01, cntFloat)))
          );
        }
        out.push({ ticker: tk, side, contracts: cnt, entry_cents: entryCents });
      }
      return out;
    } catch {
      return null;
    }
  }

  async getOrder(orderId: string): Promise<any> {
    if (!orderId) return {};
    const data = await this.request("GET", `/trade-api/v2/portfolio/orders/${orderId}`);
    return data?.order || data || {};
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    if (!orderId) return false;
    try {
      await this.request("DELETE", `/trade-api/v2/portfolio/events/orders/${orderId}`);
      return true;
    } catch {
      return false;
    }
  }

  async getSettlements(limit = 30): Promise<any[]> {
    try {
      const data = await this.request("GET", `/trade-api/v2/portfolio/settlements?limit=${Math.trunc(limit)}`);
      return data?.settlements || [];
    } catch {
      return [];
    }
  }

  async cancelTickerOrders(ticker: string): Promise<number> {
    let cancelled = 0;
    try {
      const qs = new URLSearchParams({ status: "resting", ticker, limit: "100" }).toString();
      const data = await this.request("GET", `/trade-api/v2/portfolio/orders?${qs}`);
      for (const order of data?.orders || []) {
        if (order.order_id && (await this.cancelOrder(order.order_id))) {
          cancelled++;
        }
      }
    } catch {}
    return cancelled;
  }

  async cancelAllOrders(): Promise<number> {
    let cancelled = 0;
    let cursor: string | null = null;
    while (true) {
      const params: Record<string, string> = { status: "resting", limit: "200" };
      if (cursor) params.cursor = cursor;
      const qs = new URLSearchParams(params).toString();
      const data = await this.request("GET", `/trade-api/v2/portfolio/orders?${qs}`);
      for (const order of data?.orders || []) {
        if (order.order_id && (await this.cancelOrder(order.order_id))) {
          cancelled++;
        }
      }
      cursor = data?.cursor || null;
      if (!cursor) break;
    }
    return cancelled;
  }
}
