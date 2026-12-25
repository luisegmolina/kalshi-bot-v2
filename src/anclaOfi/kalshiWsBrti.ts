/**
 * Strictly Read-Only Authenticated Kalshi WebSocket Client for CF Benchmarks 1s BRTI
 * (`cfbenchmarks_value` channel on wss://api.elections.kalshi.com/trade-api/ws/v2).
 *
 * Zero external dependencies: uses pure Node.js `tls` + `crypto` RFC 6455 framing so
 * custom Kalshi authentication headers (`KALSHI-ACCESS-KEY`, `KALSHI-ACCESS-TIMESTAMP`,
 * `KALSHI-ACCESS-SIGNATURE`) work cleanly and exact HTTP upgrade error status/bodies
 * are captured verbatim without ever logging or exposing private keys/signatures.
 *
 * STRICT SAFETY:
 * - Read-only subscription to `cfbenchmarks_value` ONLY. Never sends orders.
 * - Never writes to `kalshi-state.json` or modifies bot credentials/flags.
 * - Never logs private key material or signatures.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import tls from "tls";

export const KALSHI_WS_HOST = "api.elections.kalshi.com";
export const KALSHI_WS_PORT = 443;
export const KALSHI_WS_PATH = "/trade-api/ws/v2";

export interface KalshiReadOnlyCreds {
  apiKeyId: string;
  privateKeyPem: string;
  source:
    | "env_ancla"
    | "env_kalshi"
    | "readonly_bot_state_live"
    | "readonly_bot_state_active";
}

export interface KalshiBrtiTick {
  indexId: string;
  asset: "BTC" | "ETH";
  value: number;
  avg60sValue: number | null;
  last60s15mAvgValue: number | null;
  exchangeTsMs: number | null;
  receivedAtMs: number | null;
  sendingTsMs: number | null;
  seq: number | null;
}

export interface KalshiBrtiProbeStatus {
  attempted: boolean;
  credentialsFound: boolean;
  credentialSource: KalshiReadOnlyCreds["source"] | null;
  handshakeSucceeded: boolean;
  httpStatusCode: number | null;
  httpStatusText: string | null;
  httpErrorBody: string | null;
  wsSubscribed: boolean;
  wsSubscriptionId: number | null;
  wsError: { code?: number; msg?: string; raw?: string } | null;
  availableIndexIds: string[] | null;
  ticksReceived: number;
  lastTickAtMs: number | null;
  detail: string;
}

function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, "\n").trim();
}

function decryptBotSecretReadOnly(val: string, stateFilePath: string): string {
  if (!val) return "";
  if (!val.startsWith("enc::")) return val;
  const rest = val.slice(5);
  const [ivB64, tagB64, dataB64] = rest.split(":");
  if (!ivB64 || !tagB64 || !dataB64) return "";

  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const data = Buffer.from(dataB64, "base64");

  const candidates: string[] = [];
  const push = (m?: string | null) => {
    const t = (m || "").trim();
    if (t && !candidates.includes(t)) candidates.push(t);
  };
  push(process.env.ENCRYPTION_KEY);
  try {
    const masterPath = path.join(path.dirname(stateFilePath), ".kalshi-master.key");
    if (fs.existsSync(masterPath)) {
      push(fs.readFileSync(masterPath, "utf8"));
    }
  } catch {
    // Ignore unreadable master key
  }
  push(process.env.SECRET_KEY);

  for (const material of candidates) {
    try {
      const aesKey = crypto.createHash("sha256").update(material).digest();
      const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch {
      // Try next key material
    }
  }
  return "";
}

/**
 * Resolves Kalshi API credentials strictly in read-only mode:
 * 1. Explicit ANCLA_KALSHI_API_KEY_ID + ANCLA_KALSHI_PRIVATE_KEY_PEM (or _PATH)
 * 2. Standard KALSHI_API_KEY_ID + KALSHI_PRIVATE_KEY_PEM (or _PATH)
 * 3. Read-only inspection of existing bot persisted state (kalshi-state.json)
 */
export function resolveKalshiReadOnlyCreds(
  env: NodeJS.ProcessEnv = process.env
): KalshiReadOnlyCreds | null {
  const readPemFromEnv = (pemVar: string, pathVar: string): string => {
    const direct = (env[pemVar] || "").trim();
    if (direct) return normalizePem(direct);
    const p = (env[pathVar] || "").trim();
    if (p && fs.existsSync(p)) {
      try {
        return normalizePem(fs.readFileSync(p, "utf8"));
      } catch {
        return "";
      }
    }
    return "";
  };

  const anclaKey = (env.ANCLA_KALSHI_API_KEY_ID || "").trim();
  const anclaPem = readPemFromEnv(
    "ANCLA_KALSHI_PRIVATE_KEY_PEM",
    "ANCLA_KALSHI_PRIVATE_KEY_PATH"
  );
  if (anclaKey && anclaPem) {
    return { apiKeyId: anclaKey, privateKeyPem: anclaPem, source: "env_ancla" };
  }

  const kalshiKey = (env.KALSHI_API_KEY_ID || "").trim();
  const kalshiPem = readPemFromEnv(
    "KALSHI_PRIVATE_KEY_PEM",
    "KALSHI_PRIVATE_KEY_PATH"
  );
  if (kalshiKey && kalshiPem) {
    return { apiKeyId: kalshiKey, privateKeyPem: kalshiPem, source: "env_kalshi" };
  }

  // Strictly read-only lookup from existing kalshi-state.json (never writes)
  const explicit = (env.PERSIST_DB_PATH || "").trim();
  const diskDir = (env.RENDER_DISK_PATH || env.DATA_DIR || "").trim();
  const statePath = explicit
    ? path.resolve(explicit)
    : path.join(diskDir ? path.resolve(diskDir) : path.join(process.cwd(), "data"), "kalshi-state.json");

  if (!fs.existsSync(statePath)) return null;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as { configs?: Array<Record<string, unknown>> };
    const configs = Array.isArray(parsed.configs) ? parsed.configs : [];
    for (const c of configs) {
      const liveId = String(c.live_api_key_id || "").trim();
      const livePem = normalizePem(
        decryptBotSecretReadOnly(String(c.live_private_key_pem || ""), statePath)
      );
      if (liveId && livePem) {
        return {
          apiKeyId: liveId,
          privateKeyPem: livePem,
          source: "readonly_bot_state_live",
        };
      }
      const activeId = String(c.api_key_id || "").trim();
      const activePem = normalizePem(
        decryptBotSecretReadOnly(String(c.private_key_pem || ""), statePath)
      );
      if (activeId && activePem) {
        return {
          apiKeyId: activeId,
          privateKeyPem: activePem,
          source: "readonly_bot_state_active",
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Generates official Kalshi WebSocket authentication headers matching KalshiClient.
 */
export function buildKalshiWsAuthHeaders(
  apiKeyId: string,
  privateKeyPem: string,
  wsPath = KALSHI_WS_PATH,
  timestampMs = String(Date.now())
): Record<string, string> {
  const keyObj = crypto.createPrivateKey(normalizePem(privateKeyPem));
  const msg = Buffer.from(`${timestampMs}GET${wsPath}`, "utf8");
  let sig: Buffer;
  if (keyObj.asymmetricKeyType === "rsa" || keyObj.asymmetricKeyType === "rsa-pss") {
    sig = crypto.sign("sha256", msg, {
      key: keyObj,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
    });
  } else {
    sig = crypto.sign(null, msg, keyObj);
  }

  return {
    "KALSHI-ACCESS-KEY": apiKeyId,
    "KALSHI-ACCESS-TIMESTAMP": timestampMs,
    "KALSHI-ACCESS-SIGNATURE": sig.toString("base64"),
  };
}

/**
 * Pure parser for Kalshi `cfbenchmarks_value` WebSocket messages.
 */
export function parseCfBenchmarksWsMessage(
  msgObj: Record<string, unknown>
): KalshiBrtiTick | null {
  if (msgObj.type !== "cfbenchmarks_value") return null;
  const msg = msgObj.msg as Record<string, unknown> | undefined;
  if (!msg) return null;

  const indexId = String(msg.index_id || "").trim();
  if (!indexId) return null;

  let rawData: Record<string, unknown> | null = null;
  if (typeof msg.data === "string") {
    try {
      rawData = JSON.parse(msg.data) as Record<string, unknown>;
    } catch {
      rawData = null;
    }
  } else if (msg.data && typeof msg.data === "object") {
    rawData = msg.data as Record<string, unknown>;
  }

  const valNum = Number(rawData?.value ?? NaN);
  if (!Number.isFinite(valNum)) return null;

  const avg60sObj = msg.avg_60s_data as Record<string, unknown> | undefined;
  const avg60sVal = Number(avg60sObj?.value ?? NaN);

  const avg15mObj = msg.last_60s_windowed_average_15min as
    | Record<string, unknown>
    | undefined;
  const avg15mVal = Number(avg15mObj?.value ?? NaN);

  const rawTime = Number(rawData?.time ?? NaN);
  const exchangeTsMs = Number.isFinite(rawTime)
    ? rawTime < 1e12
      ? Math.round(rawTime * 1000)
      : Math.round(rawTime)
    : null;

  const recvAt = Number(msg.received_at ?? NaN);
  const sendingTs = Number(msgObj.sending_ts_ms ?? NaN);
  const seqNum = Number(msgObj.seq ?? NaN);

  const asset: "BTC" | "ETH" = indexId.toUpperCase().startsWith("ETH")
    ? "ETH"
    : "BTC";

  return {
    indexId,
    asset,
    value: valNum,
    avg60sValue: Number.isFinite(avg60sVal) ? avg60sVal : null,
    last60s15mAvgValue: Number.isFinite(avg15mVal) ? avg15mVal : null,
    exchangeTsMs,
    receivedAtMs: Number.isFinite(recvAt) ? Math.round(recvAt) : null,
    sendingTsMs: Number.isFinite(sendingTs) ? Math.round(sendingTs) : null,
    seq: Number.isFinite(seqNum) ? seqNum : null,
  };
}

/**
 * Encodes a masked client RFC 6455 WebSocket frame (opcode 0x1 text, 0x8 close, 0xA pong).
 */
export function encodeWsClientFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  const maskKey = crypto.randomBytes(4);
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
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

export interface DecodedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  bytesConsumed: number;
}

/**
 * Decodes one server->client RFC 6455 frame if enough bytes are buffered.
 */
export function decodeWsServerFrame(buf: Buffer): DecodedWsFrame | null {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let payloadLen = b1 & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buf.length < offset + 2) return null;
    payloadLen = buf.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buf.length < offset + 8) return null;
    payloadLen = Number(buf.readBigUInt64BE(offset));
    offset += 8;
  }

  let maskKey: Buffer | null = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buf.length < offset + payloadLen) return null;
  const rawPayload = buf.subarray(offset, offset + payloadLen);
  const payload = Buffer.from(rawPayload);
  if (maskKey) {
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= maskKey[i & 3];
    }
  }
  return { fin, opcode, payload, bytesConsumed: offset + payloadLen };
}

export interface KalshiBrtiWsCallbacks {
  onTick: (tick: KalshiBrtiTick) => void;
  onStatusChange: (status: KalshiBrtiProbeStatus) => void;
}

/**
 * Connects read-only to wss://api.elections.kalshi.com/trade-api/ws/v2 and
 * subscribes to `cfbenchmarks_value` for `["BRTI", "ETHUSD_RTI"]`.
 * Even if credentials are absent, can optionally run a safe unauthenticated probe
 * so the exact HTTP 401 server response is captured and reported honestly.
 */
export class KalshiBrtiWsClient {
  private readonly callbacks: KalshiBrtiWsCallbacks;
  private readonly indexIds: string[];
  private readonly host: string;
  private readonly port: number;
  private readonly wsPath: string;

  private socket: tls.TLSSocket | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private handshakeDone = false;
  private recvBuf: Buffer = Buffer.alloc(0);
  private fragChunks: Buffer[] = [];
  private fragOpcode = 0;
  private creds: KalshiReadOnlyCreds | null = null;

  public status: KalshiBrtiProbeStatus = {
    attempted: false,
    credentialsFound: false,
    credentialSource: null,
    handshakeSucceeded: false,
    httpStatusCode: null,
    httpStatusText: null,
    httpErrorBody: null,
    wsSubscribed: false,
    wsSubscriptionId: null,
    wsError: null,
    availableIndexIds: null,
    ticksReceived: 0,
    lastTickAtMs: null,
    detail: "not_started",
  };

  constructor(
    callbacks: KalshiBrtiWsCallbacks,
    options: {
      indexIds?: string[];
      host?: string;
      port?: number;
      wsPath?: string;
    } = {}
  ) {
    this.callbacks = callbacks;
    this.indexIds = options.indexIds ?? ["BRTI", "ETHUSD_RTI"];
    this.host = options.host ?? KALSHI_WS_HOST;
    this.port = options.port ?? KALSHI_WS_PORT;
    this.wsPath = options.wsPath ?? KALSHI_WS_PATH;
  }

  public start(
    credsOverride?: KalshiReadOnlyCreds | null,
    probeWithoutCreds = true
  ): void {
    this.stopped = false;
    this.creds =
      credsOverride !== undefined ? credsOverride : resolveKalshiReadOnlyCreds();
    this.status.attempted = true;
    this.status.credentialsFound = Boolean(this.creds);
    this.status.credentialSource = this.creds ? this.creds.source : null;

    if (!this.creds && !probeWithoutCreds) {
      this.status.detail =
        "No Kalshi API credentials found in env or read-only kalshi-state.json";
      this.callbacks.onStatusChange({ ...this.status });
      return;
    }

    this.connectOnce();
  }

  public stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try {
        if (this.handshakeDone) {
          this.socket.write(encodeWsClientFrame(Buffer.alloc(0), 0x8));
        }
        this.socket.destroy();
      } catch {
        // Ignore
      }
      this.socket = null;
    }
  }

  private connectOnce(): void {
    if (this.stopped) return;
    this.handshakeDone = false;
    this.recvBuf = Buffer.alloc(0);
    this.fragChunks = [];

    const wsKey = crypto.randomBytes(16).toString("base64");
    let authHeaders: Record<string, string> = {};
    if (this.creds) {
      try {
        authHeaders = buildKalshiWsAuthHeaders(
          this.creds.apiKeyId,
          this.creds.privateKeyPem,
          this.wsPath
        );
      } catch (err) {
        this.status.detail = `Failed to sign Kalshi WS handshake: ${err instanceof Error ? err.message : String(err)}`;
        this.callbacks.onStatusChange({ ...this.status });
        return;
      }
    }

    const headerLines = [
      `GET ${this.wsPath} HTTP/1.1`,
      `Host: ${this.host}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${wsKey}`,
      "Sec-WebSocket-Version: 13",
      "User-Agent: kalshi-bot-v2-ancla-fase1-readonly/1.0",
      ...Object.entries(authHeaders).map(([k, v]) => `${k}: ${v}`),
      "",
      "",
    ];

    const sock = tls.connect(
      { host: this.host, port: this.port, servername: this.host },
      () => {
        if (this.stopped) {
          sock.destroy();
          return;
        }
        sock.write(headerLines.join("\r\n"));
      }
    );
    this.socket = sock;
    sock.setTimeout(15_000);

    let rejectedHttpHeaders: string | null = null;
    let rejectedBodyChunks: Buffer[] = [];

    sock.on("data", (chunk: Buffer) => {
      if (this.stopped) return;
      if (rejectedHttpHeaders !== null) {
        rejectedBodyChunks.push(chunk);
        return;
      }

      this.recvBuf = Buffer.concat([this.recvBuf, chunk]);

      if (!this.handshakeDone) {
        const sepIdx = this.recvBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;

        const headerText = this.recvBuf.subarray(0, sepIdx).toString("utf8");
        const rest = this.recvBuf.subarray(sepIdx + 4);
        const firstLine = headerText.split("\r\n")[0] || "";
        const statusMatch = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})\s*(.*)$/i);
        const code = statusMatch ? Number(statusMatch[1]) : null;
        const text = statusMatch ? statusMatch[2].trim() : firstLine;

        this.status.httpStatusCode = code;
        this.status.httpStatusText = text;

        if (code !== 101) {
          rejectedHttpHeaders = headerText;
          if (rest.length > 0) rejectedBodyChunks.push(rest);
          this.recvBuf = Buffer.alloc(0);
          return;
        }

        // Upgrade 101 Switching Protocols succeeded!
        this.handshakeDone = true;
        this.reconnectAttempt = 0;
        this.status.handshakeSucceeded = true;
        this.status.httpErrorBody = null;
        this.status.detail = "ws_upgrade_101_subscribing_cfbenchmarks_value";
        sock.setTimeout(0);
        this.callbacks.onStatusChange({ ...this.status });

        // Send strictly read-only subscribe to cfbenchmarks_value
        const subPayload = JSON.stringify({
          id: 1,
          cmd: "subscribe",
          params: {
            channels: ["cfbenchmarks_value"],
            index_ids: this.indexIds,
          },
        });
        sock.write(encodeWsClientFrame(Buffer.from(subPayload, "utf8"), 0x1));

        this.recvBuf = rest;
      }

      this.drainFrames();
    });

    sock.on("end", () => {
      if (rejectedHttpHeaders !== null) {
        const body = Buffer.concat(rejectedBodyChunks).toString("utf8").trim();
        this.status.handshakeSucceeded = false;
        this.status.httpErrorBody = body || null;
        this.status.detail = this.creds
          ? `Kalshi WS handshake rejected with credentials: HTTP ${this.status.httpStatusCode} ${this.status.httpStatusText}`
          : `No Kalshi credentials in this environment; live server handshake response verified: HTTP ${this.status.httpStatusCode} ${this.status.httpStatusText}`;
        this.callbacks.onStatusChange({ ...this.status });
      }
    });

    sock.on("timeout", () => {
      if (!this.handshakeDone) {
        this.status.detail = "Kalshi WS handshake timeout (15s)";
        this.callbacks.onStatusChange({ ...this.status });
        sock.destroy();
      }
    });

    sock.on("error", (err) => {
      if (this.stopped) return;
      this.status.detail = `Kalshi WS socket error: ${err.message}`;
      this.callbacks.onStatusChange({ ...this.status });
    });

    sock.on("close", () => {
      this.socket = null;
      if (rejectedHttpHeaders !== null && this.status.httpErrorBody === null) {
        const body = Buffer.concat(rejectedBodyChunks).toString("utf8").trim();
        this.status.handshakeSucceeded = false;
        this.status.httpErrorBody = body || null;
        this.status.detail = this.creds
          ? `Kalshi WS handshake rejected with credentials: HTTP ${this.status.httpStatusCode} ${this.status.httpStatusText}`
          : `No Kalshi credentials in this environment; live server handshake response verified: HTTP ${this.status.httpStatusCode} ${this.status.httpStatusText}`;
        this.callbacks.onStatusChange({ ...this.status });
      }
      if (this.stopped) return;

      // Do NOT retry in a loop if there are no creds or 401/403 rejected auth
      if (
        !this.creds ||
        this.status.httpStatusCode === 401 ||
        this.status.httpStatusCode === 403
      ) {
        return;
      }

      const delays = [2_000, 5_000, 15_000, 30_000];
      const delayMs = delays[Math.min(this.reconnectAttempt, delays.length - 1)];
      this.reconnectAttempt += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectOnce();
      }, delayMs);
    });
  }

  private drainFrames(): void {
    while (this.recvBuf.length > 0) {
      const frame = decodeWsServerFrame(this.recvBuf);
      if (!frame) break;
      this.recvBuf = this.recvBuf.subarray(frame.bytesConsumed);

      if (frame.opcode === 0x9) {
        // Ping -> reply Pong
        if (this.socket && !this.socket.destroyed) {
          this.socket.write(encodeWsClientFrame(frame.payload, 0xa));
        }
        continue;
      }
      if (frame.opcode === 0x8) {
        // Close
        if (this.socket && !this.socket.destroyed) {
          this.socket.destroy();
        }
        return;
      }
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (frame.fin) {
          if (frame.opcode === 0x1) {
            this.handleTextMessage(frame.payload.toString("utf8"));
          }
        } else {
          this.fragOpcode = frame.opcode;
          this.fragChunks = [frame.payload];
        }
      } else if (frame.opcode === 0x0) {
        this.fragChunks.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(this.fragChunks);
          this.fragChunks = [];
          if (this.fragOpcode === 0x1) {
            this.handleTextMessage(full.toString("utf8"));
          }
        }
      }
    }
  }

  private handleTextMessage(raw: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(parsed.type || "");
    if (type === "subscribed") {
      const msg = (parsed.msg ?? {}) as Record<string, unknown>;
      const sid = Number(msg.sid ?? parsed.sid ?? NaN);
      this.status.wsSubscribed = true;
      this.status.wsSubscriptionId = Number.isFinite(sid) ? sid : null;
      this.status.wsError = null;
      this.status.detail = "subscribed_cfbenchmarks_value_awaiting_ticks";
      this.callbacks.onStatusChange({ ...this.status });

      // Query available index list on the active subscription
      if (Number.isFinite(sid) && this.socket && !this.socket.destroyed) {
        const listCmd = JSON.stringify({
          id: 2,
          cmd: "update_subscription",
          params: { sids: [sid], action: "indexlist" },
        });
        this.socket.write(encodeWsClientFrame(Buffer.from(listCmd, "utf8"), 0x1));
      }
      return;
    }

    if (type === "cfbenchmarks_value_indexlist") {
      const msg = (parsed.msg ?? {}) as Record<string, unknown>;
      if (Array.isArray(msg.index_ids)) {
        this.status.availableIndexIds = msg.index_ids.map(String);
        this.callbacks.onStatusChange({ ...this.status });
      }
      return;
    }

    if (type === "error") {
      const msg = (parsed.msg ?? {}) as Record<string, unknown>;
      this.status.wsError = {
        code: typeof msg.code === "number" ? msg.code : undefined,
        msg: typeof msg.msg === "string" ? msg.msg : undefined,
        raw: raw.slice(0, 400),
      };
      this.status.detail = `Kalshi WS error on cfbenchmarks_value: code=${msg.code ?? "?"} msg=${msg.msg ?? raw.slice(0, 120)}`;
      this.callbacks.onStatusChange({ ...this.status });
      return;
    }

    if (type === "cfbenchmarks_value") {
      const tick = parseCfBenchmarksWsMessage(parsed);
      if (!tick) return;
      this.status.ticksReceived += 1;
      this.status.lastTickAtMs = Date.now();
      this.status.detail = "streaming_cfbenchmarks_value_1s_live";
      if (this.status.ticksReceived === 1) {
        this.callbacks.onStatusChange({ ...this.status });
      }
      this.callbacks.onTick(tick);
    }
  }
}
