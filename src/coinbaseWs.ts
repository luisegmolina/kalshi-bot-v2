import crypto from "node:crypto";
import {
  buildCoinbaseCdpJwt,
  parseAndValidateCdpEcdsaKey,
  type CoinbaseCdpCredentials,
  type CoinbaseL2BookSummary,
} from "./coinbaseClient.js";

export const COINBASE_DEFAULT_WS_URL = "wss://advanced-trade-ws.coinbase.com";

export interface MinimalWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: any) => void): void;
  removeEventListener(type: string, listener: (ev: any) => void): void;
}

export type CoinbaseWebSocketFactory = (url: string) => MinimalWebSocketLike;

export interface CoinbaseWsOptions {
  wsUrl?: string;
  productIds: string[];
  credentials?: CoinbaseCdpCredentials | null;
  /** Milliseconds without ticker/L2 ticks before marking a symbol `STALE` (default: 15_000ms). */
  staleThresholdMs?: number;
  /** Milliseconds without ANY frame (including `heartbeats`) before forcing reconnect (default: 20_000ms). */
  heartbeatTimeoutMs?: number;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  clockOffsetProvider?: () => number;
  webSocketFactory?: CoinbaseWebSocketFactory;
  onBookUpdate?: (productId: string, summary: CoinbaseL2BookSummary) => void;
  onTickerUpdate?: (productId: string, price: number, bestBid: number, bestAsk: number) => void;
  onSequenceGap?: (expectedSeq: number, receivedSeq: number) => void;
  onStateChange?: (state: "CONNECTING" | "OPEN" | "RECONNECTING" | "CLOSED") => void;
}

interface InternalBookState {
  bids: Map<number, number>;
  asks: Map<number, number>;
  hasSnapshot: boolean;
  tickerPrice: number;
  tickerBestBid: number;
  tickerBestAsk: number;
  lastMarketUpdateMs: number;
}

function validateSafeWsUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "wss:") return rawUrl;
  if (
    parsed.protocol === "ws:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
  ) {
    return rawUrl;
  }
  throw new Error(`Insecure WebSocket URL rejected: ${rawUrl}. Only wss:// (or ws://127.0.0.1 mock) is permitted.`);
}

export class CoinbaseWsStream {
  private readonly wsUrl: string;
  private productIds: string[];
  private readonly credentials: CoinbaseCdpCredentials | null;
  private readonly parsedPrivateKey: crypto.KeyObject | null;
  private readonly staleThresholdMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly clockOffsetProvider: () => number;
  private readonly wsFactory: CoinbaseWebSocketFactory;
  private readonly onBookUpdate?: CoinbaseWsOptions["onBookUpdate"];
  private readonly onTickerUpdate?: CoinbaseWsOptions["onTickerUpdate"];
  private readonly onSequenceGap?: CoinbaseWsOptions["onSequenceGap"];
  private readonly onStateChange?: CoinbaseWsOptions["onStateChange"];

  private socket: MinimalWebSocketLike | null = null;
  private socketListeners: Array<{ type: string; fn: (ev: any) => void }> = [];
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;

  private closedIntentionally = false;
  private reconnectAttempts = 0;
  private lastAnyFrameMs = 0;
  private lastSequenceNum: number | null = null;
  private sequenceGapCount = 0;
  private jwtGeneratedCount = 0;
  private books = new Map<string, InternalBookState>();

  constructor(options: CoinbaseWsOptions) {
    this.wsUrl = validateSafeWsUrl(options.wsUrl || COINBASE_DEFAULT_WS_URL);
    this.productIds = Array.from(new Set((options.productIds || []).map((p) => p.trim()).filter(Boolean)));
    this.credentials = options.credentials || null;
    this.parsedPrivateKey = this.credentials
      ? parseAndValidateCdpEcdsaKey(this.credentials.privateKeyPem)
      : null;
    this.staleThresholdMs = Math.max(1_000, options.staleThresholdMs ?? 15_000);
    this.heartbeatTimeoutMs = Math.max(2_000, options.heartbeatTimeoutMs ?? 20_000);
    this.baseReconnectDelayMs = Math.max(50, options.baseReconnectDelayMs ?? 300);
    this.maxReconnectDelayMs = Math.max(this.baseReconnectDelayMs, options.maxReconnectDelayMs ?? 15_000);
    this.clockOffsetProvider = options.clockOffsetProvider || (() => 0);
    this.wsFactory =
      options.webSocketFactory ||
      ((url: string) => {
        const NativeWS = (globalThis as any).WebSocket;
        if (typeof NativeWS !== "function") {
          throw new Error("Node 22 native WebSocket is not available in globalThis.");
        }
        return new NativeWS(url) as MinimalWebSocketLike;
      });
    this.onBookUpdate = options.onBookUpdate;
    this.onTickerUpdate = options.onTickerUpdate;
    this.onSequenceGap = options.onSequenceGap;
    this.onStateChange = options.onStateChange;

    for (const pid of this.productIds) {
      this.ensureBookEntry(pid);
    }
  }

  private ensureBookEntry(productId: string): InternalBookState {
    let b = this.books.get(productId);
    if (!b) {
      b = {
        bids: new Map(),
        asks: new Map(),
        hasSnapshot: false,
        tickerPrice: 0,
        tickerBestBid: 0,
        tickerBestAsk: 0,
        lastMarketUpdateMs: 0,
      };
      this.books.set(productId, b);
    }
    return b;
  }

  start(): void {
    this.closedIntentionally = false;
    if (this.socket) return;
    this.openConnection();
  }

  private buildFreshWsJwtIfAuth(): string | undefined {
    if (!this.credentials || !this.parsedPrivateKey) return undefined;
    this.jwtGeneratedCount++;
    const nowEpochSec = Math.floor((Date.now() + this.clockOffsetProvider()) / 1000);
    return buildCoinbaseCdpJwt({
      credentials: this.credentials,
      parsedPrivateKey: this.parsedPrivateKey,
      nowEpochSec,
    });
  }

  private sendChannelCommand(type: "subscribe" | "unsubscribe", channel: "heartbeats" | "ticker" | "level2"): void {
    if (!this.socket || this.socket.readyState !== 1 || this.productIds.length === 0) return;
    const msg: Record<string, unknown> = {
      type,
      product_ids: this.productIds,
      channel,
    };
    const jwt = this.buildFreshWsJwtIfAuth();
    if (jwt) {
      msg.jwt = jwt;
    }
    this.socket.send(JSON.stringify(msg));
  }

  private openConnection(): void {
    if (this.closedIntentionally) return;
    this.detachSocketOnly();
    this.lastSequenceNum = null;

    this.onStateChange?.(this.reconnectAttempts > 0 ? "RECONNECTING" : "CONNECTING");

    let ws: MinimalWebSocketLike;
    try {
      ws = this.wsFactory(this.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    const addL = (type: string, fn: (ev: any) => void) => {
      ws.addEventListener(type, fn);
      this.socketListeners.push({ type, fn });
    };

    addL("open", () => {
      if (this.closedIntentionally || this.socket !== ws) return;
      this.reconnectAttempts = 0;
      this.lastAnyFrameMs = Date.now();
      this.onStateChange?.("OPEN");

      // Coinbase requires subscription within 5 seconds of connect — send immediately on `open`!
      this.sendChannelCommand("subscribe", "heartbeats");
      this.sendChannelCommand("subscribe", "ticker");
      this.sendChannelCommand("subscribe", "level2");
      this.startWatchdog();
    });

    addL("message", (ev: any) => {
      if (this.closedIntentionally || this.socket !== ws) return;
      this.lastAnyFrameMs = Date.now();
      const raw = typeof ev?.data === "string" ? ev.data : Buffer.isBuffer(ev?.data) ? ev.data.toString("utf8") : "";
      if (!raw) return;
      this.handleMessageJson(raw);
    });

    addL("error", () => {
      // Handled uniformly on close / watchdog
    });

    addL("close", () => {
      if (this.socket !== ws) return;
      this.detachSocketOnly();
      if (!this.closedIntentionally) {
        this.scheduleReconnect();
      }
    });
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (this.closedIntentionally || !this.socket) return;
      if (this.lastAnyFrameMs > 0 && Date.now() - this.lastAnyFrameMs > this.heartbeatTimeoutMs) {
        this.detachSocketOnly();
        this.scheduleReconnect();
      }
    }, Math.min(2_000, Math.max(250, Math.floor(this.heartbeatTimeoutMs / 3))));
    if (typeof (this.watchdogTimer as any).unref === "function") {
      (this.watchdogTimer as any).unref();
    }
  }

  private scheduleReconnect(): void {
    if (this.closedIntentionally || this.reconnectTimer) return;
    const expDelay = Math.min(
      this.maxReconnectDelayMs,
      this.baseReconnectDelayMs * Math.pow(2, Math.min(8, this.reconnectAttempts))
    );
    const jitter = Math.floor(Math.random() * Math.max(20, expDelay * 0.25));
    this.reconnectAttempts++;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openConnection();
    }, expDelay + jitter);
    if (typeof (this.reconnectTimer as any).unref === "function") {
      (this.reconnectTimer as any).unref();
    }
  }

  private handleMessageJson(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // 1. Sequence gap detection across frames carrying `sequence_num`
    if (typeof msg?.sequence_num === "number" && Number.isFinite(msg.sequence_num)) {
      const seq = msg.sequence_num;
      if (this.lastSequenceNum !== null && seq > this.lastSequenceNum + 1) {
        this.sequenceGapCount++;
        const expected = this.lastSequenceNum + 1;
        this.lastSequenceNum = null;
        // Invalidate local L2 books until fresh snapshot arrives and immediately re-subscribe `level2`!
        for (const b of this.books.values()) {
          b.hasSnapshot = false;
          b.bids.clear();
          b.asks.clear();
        }
        this.onSequenceGap?.(expected, seq);
        this.sendChannelCommand("unsubscribe", "level2");
        this.sendChannelCommand("subscribe", "level2");
        return;
      }
      this.lastSequenceNum = seq;
    }

    const channel = String(msg?.channel || "");
    const events: any[] = Array.isArray(msg?.events) ? msg.events : [];
    const nowMs = Date.now();

    if (channel === "ticker") {
      for (const ev of events) {
        const tickers: any[] = Array.isArray(ev?.tickers) ? ev.tickers : [];
        for (const tk of tickers) {
          const pid = String(tk?.product_id || "");
          if (!pid) continue;
          const b = this.ensureBookEntry(pid);
          const price = Number(tk?.price || 0);
          const bestBid = Number(tk?.best_bid || 0);
          const bestAsk = Number(tk?.best_ask || 0);
          if (price > 0) b.tickerPrice = price;
          if (bestBid > 0) b.tickerBestBid = bestBid;
          if (bestAsk > 0) b.tickerBestAsk = bestAsk;
          b.lastMarketUpdateMs = nowMs;
          if (price > 0 || (bestBid > 0 && bestAsk > bestBid)) {
            this.onTickerUpdate?.(pid, price, bestBid, bestAsk);
          }
        }
      }
      return;
    }

    if (channel === "l2_data" || channel === "level2") {
      for (const ev of events) {
        const pid = String(ev?.product_id || "");
        if (!pid) continue;
        const b = this.ensureBookEntry(pid);
        const evType = String(ev?.type || "").toLowerCase();
        const updates: any[] = Array.isArray(ev?.updates) ? ev.updates : [];

        if (evType === "snapshot") {
          b.bids.clear();
          b.asks.clear();
          b.hasSnapshot = true;
        } else if (!b.hasSnapshot) {
          // Ignore orphan incremental updates before initial snapshot
          continue;
        }

        for (const u of updates) {
          const side = String(u?.side || "").toLowerCase();
          const px = Number(u?.price_level);
          const qty = Number(u?.new_quantity);
          if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(qty) || qty < 0) continue;

          const sideMap = side === "bid" ? b.bids : b.asks;
          if (qty === 0) {
            sideMap.delete(px);
          } else {
            sideMap.set(px, qty);
          }
        }

        // Bound L2 Maps strictly near top-of-book (Top 32 levels) to eliminate unbounded
        // thousands-of-levels retention and per-frame O(N log N) sorting churn on 512 MB containers.
        CoinbaseWsStream.trimSideMapToTopN(b.bids, "bid", 32, 64);
        CoinbaseWsStream.trimSideMapToTopN(b.asks, "ask", 32, 64);

        b.lastMarketUpdateMs = nowMs;
        const summary = this.computeBookSummaryFromState(pid, b, String(msg?.timestamp || ""));
        if (summary) {
          this.onBookUpdate?.(pid, summary);
        }
      }
    }
  }

  private static trimSideMapToTopN(
    sideMap: Map<number, number>,
    side: "bid" | "ask",
    keepN = 32,
    triggerSize = 64
  ): number {
    if (sideMap.size <= triggerSize) return 0;
    const entries = Array.from(sideMap.entries());
    entries.sort(side === "bid" ? (a, c) => c[0] - a[0] : (a, c) => a[0] - c[0]);
    const dropped = Math.max(0, entries.length - keepN);
    sideMap.clear();
    const limit = Math.min(keepN, entries.length);
    for (let i = 0; i < limit; i++) {
      sideMap.set(entries[i][0], entries[i][1]);
    }
    return dropped;
  }

  /** Trims all tracked L2 side maps down to top-N levels (called during periodic memory housekeeping). */
  pruneBooks(keepN = 24): number {
    let dropped = 0;
    for (const b of this.books.values()) {
      dropped += CoinbaseWsStream.trimSideMapToTopN(b.bids, "bid", keepN, keepN);
      dropped += CoinbaseWsStream.trimSideMapToTopN(b.asks, "ask", keepN, keepN);
    }
    return dropped;
  }

  private computeBookSummaryFromState(
    productId: string,
    b: InternalBookState,
    timestampIso: string
  ): CoinbaseL2BookSummary | null {
    let sortedBids: Array<[number, number]> = [];
    let sortedAsks: Array<[number, number]> = [];

    if (b.hasSnapshot && b.bids.size > 0 && b.asks.size > 0) {
      sortedBids = Array.from(b.bids.entries()).sort((a, c) => c[0] - a[0]);
      sortedAsks = Array.from(b.asks.entries()).sort((a, c) => a[0] - c[0]);
    } else if (b.tickerBestBid > 0 && b.tickerBestAsk > b.tickerBestBid) {
      sortedBids = [[b.tickerBestBid, 1]];
      sortedAsks = [[b.tickerBestAsk, 1]];
    } else {
      return null;
    }

    const bestBid = sortedBids[0][0];
    const bestAsk = sortedAsks[0][0];
    if (bestBid <= 0 || bestAsk <= bestBid) return null;

    const midPrice = (bestBid + bestAsk) / 2;
    const spreadBps = ((bestAsk - bestBid) / midPrice) * 10_000;

    let bidDepth = 0;
    let askDepth = 0;
    for (let i = 0; i < Math.min(5, sortedBids.length); i++) bidDepth += sortedBids[i][1];
    for (let i = 0; i < Math.min(5, sortedAsks.length); i++) askDepth += sortedAsks[i][1];
    const denom = bidDepth + askDepth;
    const obi = denom > 0 ? (bidDepth - askDepth) / denom : 0;

    return {
      productId,
      bestBid,
      bestAsk,
      midPrice,
      spreadBps: Number(spreadBps.toFixed(3)),
      obi: Number(obi.toFixed(4)),
      bidDepthTop5Contracts: bidDepth,
      askDepthTop5Contracts: askDepth,
      timestampIso: timestampIso || new Date(b.lastMarketUpdateMs).toISOString(),
    };
  }

  isSymbolStale(productId: string, nowMs = Date.now()): boolean {
    const b = this.books.get(productId);
    if (!b || b.lastMarketUpdateMs <= 0) return true;
    return nowMs - b.lastMarketUpdateMs > this.staleThresholdMs;
  }

  /**
   * Fail-closed L2 reader: returns `{ stale: true, summary: null }` whenever ticks haven't arrived within `staleThresholdMs`
   * or when L2 book is currently resyncing after a sequence gap.
   */
  getLiveBook(
    productId: string,
    nowMs = Date.now()
  ): { stale: boolean; ageMs: number; summary: CoinbaseL2BookSummary | null } {
    const b = this.books.get(productId);
    if (!b || b.lastMarketUpdateMs <= 0) {
      return { stale: true, ageMs: Infinity, summary: null };
    }
    const ageMs = Math.max(0, nowMs - b.lastMarketUpdateMs);
    if (ageMs > this.staleThresholdMs) {
      return { stale: true, ageMs, summary: null };
    }
    const summary = this.computeBookSummaryFromState(productId, b, new Date(b.lastMarketUpdateMs).toISOString());
    if (!summary) {
      return { stale: true, ageMs, summary: null };
    }
    return { stale: false, ageMs, summary };
  }

  getDiagnostics() {
    let totalBidLevels = 0;
    let totalAskLevels = 0;
    for (const b of this.books.values()) {
      totalBidLevels += b.bids.size;
      totalAskLevels += b.asks.size;
    }
    return {
      connected: Boolean(this.socket && this.socket.readyState === 1),
      reconnectAttempts: this.reconnectAttempts,
      sequenceGapCount: this.sequenceGapCount,
      jwtGeneratedCount: this.jwtGeneratedCount,
      activeListenerCount: this.socketListeners.length,
      hasReconnectTimer: Boolean(this.reconnectTimer),
      hasWatchdogTimer: Boolean(this.watchdogTimer),
      trackedBookBidLevels: totalBidLevels,
      trackedBookAskLevels: totalAskLevels,
    };
  }

  private detachSocketOnly(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      for (const l of this.socketListeners) {
        try {
          ws.removeEventListener(l.type, l.fn);
        } catch {
          // ignore
        }
      }
      this.socketListeners = [];
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(1000, "client_cleanup");
        }
      } catch {
        // ignore
      }
    } else {
      this.socketListeners = [];
    }
  }

  close(): void {
    this.closedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detachSocketOnly();
    for (const b of this.books.values()) {
      b.bids.clear();
      b.asks.clear();
      b.hasSnapshot = false;
    }
    this.onStateChange?.("CLOSED");
  }
}
