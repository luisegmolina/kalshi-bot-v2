import crypto from "crypto";
import https from "https";
import type { Duplex } from "stream";
import { resolveKalshiWsUrl } from "./kalshiEndpoints.js";

export const DEMO_WS_URL = resolveKalshiWsUrl("demo");
export const LIVE_WS_URL = resolveKalshiWsUrl("live");

export interface LiveBookSummary {
  yes_levels: Array<[number, number]>;
  no_levels: Array<[number, number]>;
  yes_bid: number | null;
  no_bid: number | null;
  yes_ask: number | null;
  no_ask: number | null;
  updated_at_ms: number;
}

interface TickerOrderbookState {
  yes: Map<number, number>;
  no: Map<number, number>;
  updatedAtMs: number;
  cachedSummary?: { topN: number; summary: LiveBookSummary } | null;
}

function normalizeDollarCents(rawPx: any): number | null {
  if (rawPx === undefined || rawPx === null) return null;
  const s = String(rawPx).trim();
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  // If string explicitly contains decimal (e.g. "0.7600" or "0.0100") or n < 1, treat as dollars
  if (s.includes(".") || n < 1.0) {
    const c = Math.round(n * 100);
    return c >= 1 && c <= 99 ? c : null;
  }
  const c = Math.round(n);
  return c >= 1 && c <= 99 ? c : null;
}

function normalizeIntCents(rawPx: any): number | null {
  if (rawPx === undefined || rawPx === null) return null;
  const s = String(rawPx).trim();
  if (s.includes(".")) return normalizeDollarCents(rawPx);
  const n = Math.round(Number(s));
  return Number.isFinite(n) && n >= 1 && n <= 99 ? n : null;
}

/**
 * Pure L2 orderbook delta state reducer for Kalshi V2 WebSocket `orderbook_snapshot` & `orderbook_delta` messages.
 * Tracks exact fixed-point contract quantities and prunes any crossed opposite-side levels so
 * `yes_bid + no_bid <= 99` (`yes_bid < yes_ask`) holds strictly at all times.
 */
export function applyOrderbookWsEvent(
  state: TickerOrderbookState | undefined,
  eventType: "orderbook_snapshot" | "orderbook_delta",
  msg: any,
  nowMs = Date.now()
): TickerOrderbookState {
  const next: TickerOrderbookState =
    eventType === "orderbook_snapshot" || !state
      ? { yes: new Map<number, number>(), no: new Map<number, number>(), updatedAtMs: nowMs }
      : { yes: new Map(state.yes), no: new Map(state.no), updatedAtMs: nowMs };

  if (eventType === "orderbook_snapshot") {
    const hasYesDollars = Array.isArray(msg?.yes_dollars);
    const hasNoDollars = Array.isArray(msg?.no_dollars);
    const yesArr = hasYesDollars ? msg.yes_dollars : Array.isArray(msg?.yes) ? msg.yes : [];
    const noArr = hasNoDollars ? msg.no_dollars : Array.isArray(msg?.no) ? msg.no : [];
    for (const row of yesArr) {
      if (Array.isArray(row) && row.length >= 2) {
        const px = hasYesDollars ? normalizeDollarCents(row[0]) : normalizeIntCents(row[0]);
        const qty = Number(row[1] || 0);
        if (px !== null && Number.isFinite(qty) && qty > 0.0001) next.yes.set(px, qty);
      }
    }
    for (const row of noArr) {
      if (Array.isArray(row) && row.length >= 2) {
        const px = hasNoDollars ? normalizeDollarCents(row[0]) : normalizeIntCents(row[0]);
        const qty = Number(row[1] || 0);
        if (px !== null && Number.isFinite(qty) && qty > 0.0001) next.no.set(px, qty);
      }
    }
    return next;
  }

  // Incremental delta update
  const sideRaw = String(msg?.side || "yes").toLowerCase();
  const isNo = sideRaw === "no";
  const targetMap = isNo ? next.no : next.yes;
  const oppMap = isNo ? next.yes : next.no;
  const px =
    msg?.price_dollars !== undefined && msg?.price_dollars !== null
      ? normalizeDollarCents(msg.price_dollars)
      : normalizeIntCents(msg?.price);
  const delta = Number(msg?.delta_fp ?? msg?.delta ?? 0);
  if (px !== null && Number.isFinite(delta) && delta !== 0) {
    const updatedQty = Number(((targetMap.get(px) || 0) + delta).toFixed(4));
    if (updatedQty <= 0.0001) {
      targetMap.delete(px);
    } else {
      targetMap.set(px, updatedQty);
      // Single-book matching invariant: a live bid at `px` on one side means any resting bid > (100 - px)
      // on the opposite side is strictly crossed (`yes_bid + no_bid > 100` / `yes_bid > yes_ask`) and cannot rest on the book
      const crossThreshold = 100 - px;
      for (const oppPx of oppMap.keys()) {
        if (oppPx > crossThreshold) {
          oppMap.delete(oppPx);
        }
      }
    }
  }
  return next;
}

/**
 * Zero-copy in-place variant of `applyOrderbookWsEvent` for the live WebSocket hot path.
 * Avoids cloning both `yes` and `no` Maps on every incremental delta tick (hundreds/sec across 21+ series)
 * and invalidates the memoized `cachedSummary` so `getBookSummary()` stays O(1) between ticks.
 */
export function applyOrderbookWsEventInPlace(
  state: TickerOrderbookState | undefined,
  eventType: "orderbook_snapshot" | "orderbook_delta",
  msg: any,
  nowMs = Date.now()
): TickerOrderbookState {
  if (eventType === "orderbook_snapshot" || !state) {
    const fresh = applyOrderbookWsEvent(undefined, eventType, msg, nowMs);
    fresh.cachedSummary = null;
    return fresh;
  }
  state.updatedAtMs = nowMs;
  state.cachedSummary = null;
  const sideRaw = String(msg?.side || "yes").toLowerCase();
  const isNo = sideRaw === "no";
  const targetMap = isNo ? state.no : state.yes;
  const oppMap = isNo ? state.yes : state.no;
  const px =
    msg?.price_dollars !== undefined && msg?.price_dollars !== null
      ? normalizeDollarCents(msg.price_dollars)
      : normalizeIntCents(msg?.price);
  const delta = Number(msg?.delta_fp ?? msg?.delta ?? 0);
  if (px !== null && Number.isFinite(delta) && delta !== 0) {
    const updatedQty = Number(((targetMap.get(px) || 0) + delta).toFixed(4));
    if (updatedQty <= 0.0001) {
      targetMap.delete(px);
    } else {
      targetMap.set(px, updatedQty);
      const crossThreshold = 100 - px;
      for (const oppPx of oppMap.keys()) {
        if (oppPx > crossThreshold) {
          oppMap.delete(oppPx);
        }
      }
    }
  }
  return state;
}

export function summarizeBookState(state: TickerOrderbookState, topN = 3): LiveBookSummary {
  const yesLv: Array<[number, number]> = Array.from(state.yes.entries())
    .map(([p, q]): [number, number] => [p, Math.floor(q + 1e-6)])
    .filter(([, q]) => q >= 1)
    .sort((a, b) => b[0] - a[0])
    .slice(0, topN);
  const noLv: Array<[number, number]> = Array.from(state.no.entries())
    .map(([p, q]): [number, number] => [p, Math.floor(q + 1e-6)])
    .filter(([, q]) => q >= 1)
    .sort((a, b) => b[0] - a[0])
    .slice(0, topN);
  const yesBid = yesLv.length ? yesLv[0][0] : null;
  const noBid = noLv.length ? noLv[0][0] : null;
  return {
    yes_levels: yesLv,
    no_levels: noLv,
    yes_bid: yesBid,
    no_bid: noBid,
    yes_ask: noBid !== null ? 100 - noBid : null,
    no_ask: yesBid !== null ? 100 - yesBid : null,
    updated_at_ms: state.updatedAtMs,
  };
}

/**
 * Encodes an outbound client-to-server masked RFC 6455 WebSocket frame.
 */
export function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

/**
 * Native zero-dependency Kalshi Trade API v2 WebSocket stream (`orderbook_delta` + `fill`).
 * Automatically reconnects with exponential backoff and falls back cleanly if unavailable.
 */
export class KalshiWsStream {
  private wsUrl: string;
  private signHeadersFn: (method: string, path: string) => Record<string, string>;
  private socket: Duplex | null = null;
  private req: ReturnType<typeof https.request> | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private fragBufs: Buffer[] = [];
  private fragBytes = 0;
  private connected = false;
  private closedByOwner = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private cmdId = 1;
  private orderbookSid: number | null = null;
  private orderbookSubscribePending = false;
  private queuedOrderbookTickers = new Set<string>();
  private subscribedTickers = new Set<string>();
  private books = new Map<string, TickerOrderbookState>();
  private maxSubscribedTickers: number;
  lastMessageAtMs = 0;
  onFillCallback: ((fillMsg: any) => void) | null = null;
  onOrderbookTickCallback: ((ticker: string) => void) | null = null;

  constructor(
    mode: string,
    signHeadersFn: (method: string, path: string) => Record<string, string>,
    maxSubscribedTickers = 40
  ) {
    this.wsUrl = resolveKalshiWsUrl(mode);
    this.signHeadersFn = signHeadersFn;
    this.maxSubscribedTickers = Math.max(10, Math.trunc(maxSubscribedTickers || 40));
  }

  isConnected(): boolean {
    return this.connected;
  }

  ensureSubscribed(tickers: string[]): void {
    const clean = tickers.map((t) => String(t || "").trim()).filter(Boolean);
    let added = false;
    const newlyAdded: string[] = [];
    const evicted: string[] = [];
    for (const tk of clean) {
      if (!this.subscribedTickers.has(tk)) {
        if (this.subscribedTickers.size >= this.maxSubscribedTickers) {
          // Prune oldest subscribed ticker & book AND unsubscribe on wire so 24/7 operation stays bounded
          const oldest = this.subscribedTickers.values().next().value;
          if (oldest) {
            this.subscribedTickers.delete(oldest);
            this.books.delete(oldest);
            evicted.push(oldest);
          }
        }
        this.subscribedTickers.add(tk);
        newlyAdded.push(tk);
        added = true;
      }
    }
    if (!this.closedByOwner && !this.connected && !this.req && !this.reconnectTimer) {
      this.connect();
      return;
    }
    if (this.connected && evicted.length > 0 && this.orderbookSid !== null) {
      this.sendJson({
        id: this.cmdId++,
        cmd: "update_subscription",
        params: {
          sid: this.orderbookSid,
          action: "delete_markets",
          market_tickers: evicted,
        },
      });
    }
    if (added && this.connected && newlyAdded.length > 0) {
      if (this.orderbookSid !== null) {
        this.sendJson({
          id: this.cmdId++,
          cmd: "update_subscription",
          params: {
            sid: this.orderbookSid,
            action: "add_markets",
            market_tickers: newlyAdded,
          },
        });
      } else if (!this.orderbookSubscribePending) {
        this.orderbookSubscribePending = true;
        this.sendJson({
          id: this.cmdId++,
          cmd: "subscribe",
          params: {
            channels: ["orderbook_delta"],
            market_tickers: Array.from(this.subscribedTickers),
          },
        });
      } else {
        for (const tk of newlyAdded) {
          this.queuedOrderbookTickers.add(tk);
        }
      }
    }
  }

  getBookSummary(
    ticker: string,
    maxAgeMs = 3500,
    topN = 5,
    quietConnectionMaxAgeMs?: number
  ): LiveBookSummary | null {
    if (!this.connected) return null;
    const st = this.books.get(ticker);
    if (!st) return null;
    const nowMs = Date.now();
    // On an active WS connection (recent frames/pongs on the socket), a quiet market
    // with no orderbook deltas for >3.5s still has a valid resting L2 state; keeping it
    // avoids unnecessary HTTP /orderbook bursts across 20+ series every few seconds.
    const wsLinkFresh = this.lastMessageAtMs > 0 && nowMs - this.lastMessageAtMs <= 30_000;
    const effectiveMaxAgeMs =
      wsLinkFresh && quietConnectionMaxAgeMs !== undefined && quietConnectionMaxAgeMs > maxAgeMs
        ? quietConnectionMaxAgeMs
        : maxAgeMs;
    if (nowMs - st.updatedAtMs > effectiveMaxAgeMs) return null;
    if (st.yes.size === 0 && st.no.size === 0) return null;
    const summary =
      st.cachedSummary && st.cachedSummary.topN === topN
        ? st.cachedSummary.summary
        : (() => {
            const s = summarizeBookState(st, topN);
            st.cachedSummary = { topN, summary: s };
            return s;
          })();
    if (summary.yes_bid !== null && summary.no_bid !== null && summary.yes_bid + summary.no_bid > 100) {
      // Defensive guard: discard crossed book state and re-request fresh snapshot
      this.books.delete(ticker);
      if (this.orderbookSid !== null) {
        this.sendJson({
          id: this.cmdId++,
          cmd: "update_subscription",
          params: { sid: this.orderbookSid, action: "delete_markets", market_tickers: [ticker] },
        });
        this.sendJson({
          id: this.cmdId++,
          cmd: "update_subscription",
          params: { sid: this.orderbookSid, action: "add_markets", market_tickers: [ticker] },
        });
      } else {
        this.sendJson({
          id: this.cmdId++,
          cmd: "subscribe",
          params: { channels: ["orderbook_delta"], market_tickers: [ticker] },
        });
      }
      return null;
    }
    return summary;
  }

  connect(): void {
    if (this.closedByOwner || this.connected || this.req) return;
    if (process.env.NODE_ENV === "test") return;

    try {
      const parsed = new URL(this.wsUrl);
      const authHeaders = this.signHeadersFn("GET", parsed.pathname);
      const secKey = crypto.randomBytes(16).toString("base64");

      const req = https.request({
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: "GET",
        headers: {
          ...authHeaders,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": secKey,
        },
        timeout: 6000,
      });
      this.req = req;

      req.on("upgrade", (res, socket, head) => {
        this.req = null;
        const expectedAccept = crypto
          .createHash("sha1")
          .update(`${secKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        if (res.headers["sec-websocket-accept"] !== expectedAccept) {
          socket.destroy();
          this.scheduleReconnect();
          return;
        }
        this.socket = socket;
        this.connected = true;
        this.reconnectAttempts = 0;
        this.lastMessageAtMs = Date.now();
        this.rxBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
        this.fragBufs = [];
        this.fragBytes = 0;

        socket.on("data", (chunk: Buffer) => this.onData(chunk));
        socket.on("error", () => this.handleDisconnect());
        socket.on("close", () => this.handleDisconnect());

        this.startPingLoop();
        this.sendInitialSubscriptions();
        if (this.rxBuf.length > 0) this.parseFrames();
      });

      req.on("response", (res) => {
        res.resume();
        this.req = null;
        this.scheduleReconnect();
      });

      req.on("timeout", () => {
        req.destroy();
        this.req = null;
        this.scheduleReconnect();
      });

      req.on("error", () => {
        this.req = null;
        this.scheduleReconnect();
      });

      req.end();
    } catch {
      this.req = null;
      this.scheduleReconnect();
    }
  }

  private sendInitialSubscriptions(): void {
    const tickers = Array.from(this.subscribedTickers);
    this.sendJson({
      id: this.cmdId++,
      cmd: "subscribe",
      params: {
        channels: ["fill"],
      },
    });
    if (tickers.length > 0) {
      this.orderbookSubscribePending = true;
      this.sendJson({
        id: this.cmdId++,
        cmd: "subscribe",
        params: {
          channels: ["orderbook_delta"],
          market_tickers: tickers,
        },
      });
    }
  }

  private sendJson(obj: Record<string, any>): void {
    if (!this.connected || !this.socket || this.socket.destroyed) return;
    try {
      const frame = encodeClientWsFrame(0x01, Buffer.from(JSON.stringify(obj), "utf8"));
      this.socket.write(frame);
    } catch {}
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (!this.connected || !this.socket || this.socket.destroyed) return;
      // Detect half-open / NAT-dropped zombie TCP sockets (>65s without Pong or message) and trigger clean reconnect
      if (this.lastMessageAtMs > 0 && Date.now() - this.lastMessageAtMs > 65_000) {
        this.handleDisconnect();
        return;
      }
      try {
        this.socket.write(encodeClientWsFrame(0x09, Buffer.from("ping")));
      } catch {
        this.handleDisconnect();
      }
    }, 20_000);
    if (typeof this.pingTimer.unref === "function") this.pingTimer.unref();
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private onData(chunk: Buffer): void {
    if (this.rxBuf.length + chunk.length > 2 * 1024 * 1024) {
      // Safety cap against malformed oversized frames
      this.handleDisconnect();
      return;
    }
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    this.parseFrames();
  }

  private parseFrames(): void {
    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0];
      const b1 = this.rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) return;
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) return;
        const hi = this.rxBuf.readUInt32BE(2);
        const lo = this.rxBuf.readUInt32BE(6);
        payloadLen = hi * 0x100000000 + lo;
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (this.rxBuf.length < totalFrameLen) return;

      let payload = this.rxBuf.subarray(offset + maskBytes, totalFrameLen);
      if (masked) {
        const mask = this.rxBuf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }
      const remaining = this.rxBuf.subarray(totalFrameLen);
      if (remaining.length === 0) {
        this.rxBuf = Buffer.alloc(0);
      } else if (remaining.byteOffset > 65_536) {
        // Detach small remainder from a large parent slab so GC can reclaim it immediately.
        this.rxBuf = Buffer.from(remaining);
      } else {
        this.rxBuf = remaining;
      }

      if (opcode === 0x08) {
        // Close frame
        this.handleDisconnect();
        return;
      } else if (opcode === 0x09) {
        // Ping -> reply with Pong (0x0A)
        if (this.socket && !this.socket.destroyed) {
          try {
            this.socket.write(encodeClientWsFrame(0x0a, payload));
          } catch {}
        }
      } else if (opcode === 0x0a) {
        // Pong
        this.lastMessageAtMs = Date.now();
      } else if (opcode === 0x01 || opcode === 0x00) {
        if (fin && this.fragBufs.length === 0) {
          // Fast zero-copy path for unfragmented single-frame messages (99.9% of Kalshi WS frames)
          this.handleTextMessage(payload.toString("utf8"));
        } else {
          if (this.fragBytes + payload.length > 2 * 1024 * 1024) {
            this.fragBufs = [];
            this.fragBytes = 0;
            this.handleDisconnect();
            return;
          }
          this.fragBufs.push(Buffer.from(payload));
          this.fragBytes += payload.length;
          if (fin) {
            const full = this.fragBufs.length === 1 ? this.fragBufs[0] : Buffer.concat(this.fragBufs);
            this.fragBufs = [];
            this.fragBytes = 0;
            this.handleTextMessage(full.toString("utf8"));
          }
        }
      }
    }
  }

  private handleTextMessage(rawText: string): void {
    this.lastMessageAtMs = Date.now();
    try {
      const pkt = JSON.parse(rawText);
      const t = String(pkt?.type || "");
      const msg = pkt?.msg || pkt;
      if (t === "subscribed") {
        const ch = String(msg?.channel || "").toLowerCase();
        const sidNum = Number(msg?.sid ?? pkt?.sid);
        if (ch === "orderbook_delta" && Number.isFinite(sidNum)) {
          this.orderbookSid = sidNum;
          this.orderbookSubscribePending = false;
          if (this.queuedOrderbookTickers.size > 0) {
            const queued = Array.from(this.queuedOrderbookTickers);
            this.queuedOrderbookTickers.clear();
            this.sendJson({
              id: this.cmdId++,
              cmd: "update_subscription",
              params: {
                sid: this.orderbookSid,
                action: "add_markets",
                market_tickers: queued,
              },
            });
          }
        }
      } else if (t === "orderbook_snapshot" || t === "orderbook_delta") {
        const sidNum = Number(pkt?.sid ?? msg?.sid);
        if (this.orderbookSid === null && Number.isFinite(sidNum)) {
          this.orderbookSid = sidNum;
          this.orderbookSubscribePending = false;
        }
        const tk = String(msg?.market_ticker || msg?.ticker || "").trim();
        if (tk) {
          const prev = this.books.get(tk);
          this.books.set(tk, applyOrderbookWsEventInPlace(prev, t, msg, this.lastMessageAtMs));
          if (this.onOrderbookTickCallback) {
            this.onOrderbookTickCallback(tk);
          }
        }
      } else if (t === "fill") {
        if (this.onFillCallback) {
          this.onFillCallback(msg);
        }
      }
    } catch {}
  }

  private handleDisconnect(): void {
    this.connected = false;
    this.orderbookSid = null;
    this.orderbookSubscribePending = false;
    this.queuedOrderbookTickers.clear();
    this.stopPingLoop();
    this.rxBuf = Buffer.alloc(0);
    this.fragBufs = [];
    this.fragBytes = 0;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
    this.books.clear();
    if (!this.closedByOwner) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closedByOwner || this.reconnectTimer || process.env.NODE_ENV === "test") return;
    const delayMs = Math.min(30_000, 1500 * Math.pow(2, Math.min(this.reconnectAttempts++, 4)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    if (typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }

  close(): void {
    this.closedByOwner = true;
    this.stopPingLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.req) {
      try {
        this.req.destroy();
      } catch {}
      this.req = null;
    }
    if (this.socket) {
      try {
        this.socket.write(encodeClientWsFrame(0x08, Buffer.alloc(0)));
        this.socket.destroy();
      } catch {}
      this.socket = null;
    }
    this.connected = false;
    this.orderbookSid = null;
    this.books.clear();
  }
}
