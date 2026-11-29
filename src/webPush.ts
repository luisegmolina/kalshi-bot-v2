import crypto from "crypto";
import fs from "fs";
import path from "path";

export interface VapidKeys {
  publicKey: string; // URL-safe base64 uncompressed P-256 point (65 bytes)
  privateKeyJwk: crypto.JsonWebKeyInput["key"];
}

export interface WebPushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Buffer {
  const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  return Buffer.from(clean + pad, "base64");
}

let cachedVapid: VapidKeys | null = null;

export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pubJwk = publicKey.export({ format: "jwk" });
  const privJwk = privateKey.export({ format: "jwk" });
  const x = fromBase64Url(String(pubJwk.x || ""));
  const y = fromBase64Url(String(pubJwk.y || ""));
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: toBase64Url(uncompressed),
    privateKeyJwk: privJwk,
  };
}

export function getOrCreateVapidKeys(persistFilePath: string | null): VapidKeys {
  if (cachedVapid) return cachedVapid;

  if (persistFilePath) {
    const vapidPath = path.join(path.dirname(persistFilePath), ".kalshi-vapid.json");
    try {
      if (fs.existsSync(vapidPath)) {
        const parsed = JSON.parse(fs.readFileSync(vapidPath, "utf8"));
        if (parsed?.publicKey && parsed?.privateKeyJwk?.d) {
          cachedVapid = parsed;
          return parsed;
        }
      }
      const generated = generateVapidKeys();
      fs.mkdirSync(path.dirname(vapidPath), { recursive: true });
      fs.writeFileSync(vapidPath, JSON.stringify(generated), { encoding: "utf8", mode: 0o600 });
      cachedVapid = generated;
      return generated;
    } catch {
      // Fall back to in-memory keys below
    }
  }

  cachedVapid = generateVapidKeys();
  return cachedVapid;
}

export function resetVapidCacheForTest(): void {
  cachedVapid = null;
}

/**
 * Signs an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<publicKey>`) using ES256 (P-256).
 */
export function createVapidAuthorizationHeader(
  endpoint: string,
  vapid: VapidKeys,
  subject = "mailto:alerts@kalshiquant.local",
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const parsed = new URL(endpoint);
  const aud = `${parsed.protocol}//${parsed.host}`;
  const headerB64 = toBase64Url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const payloadB64 = toBase64Url(
    Buffer.from(
      JSON.stringify({
        aud,
        exp: nowSec + 12 * 3600,
        sub: subject,
      }),
      "utf8"
    )
  );
  const unsignedToken = `${headerB64}.${payloadB64}`;
  const privKey = crypto.createPrivateKey({ key: vapid.privateKeyJwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(unsignedToken, "utf8"), {
    key: privKey,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${unsignedToken}.${toBase64Url(sig)}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

function hkdfSha256(ikm: Buffer, salt: Buffer, info: Buffer, length: number): Buffer {
  const prk = crypto.createHmac("sha256", salt).update(ikm).digest();
  const t1 = crypto.createHmac("sha256", prk).update(Buffer.concat([info, Buffer.from([1])])).digest();
  return t1.subarray(0, length);
}

/**
 * Encrypts a UTF-8 push payload using RFC 8291 (`aes128gcm` Content-Encoding for Web Push).
 */
export function encryptWebPushPayload(plaintext: string, p256dhB64: string, authB64: string): Buffer {
  const uaPublic = fromBase64Url(p256dhB64);
  const authSecret = fromBase64Url(authB64);
  if (uaPublic.length !== 65 || authSecret.length < 12) {
    throw new Error("Invalid Web Push subscription keys (p256dh/auth).");
  }

  const serverEcdh = crypto.createECDH("prime256v1");
  const asPublic = serverEcdh.generateKeys(); // 65-byte uncompressed point
  const ecdhSecret = serverEcdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "ascii"), uaPublic, asPublic]);
  const ikm = hkdfSha256(ecdhSecret, authSecret, keyInfo, 32);

  const cekInfo = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
  const nonceInfo = Buffer.from("Content-Encoding: nonce\0", "ascii");
  const cek = hkdfSha256(ikm, salt, cekInfo, 16);
  const nonce = hkdfSha256(ikm, salt, nonceInfo, 12);

  // Record delimiter 0x02 (final record)
  const plainRecord = Buffer.concat([Buffer.from(plaintext, "utf8"), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plainRecord), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 aes128gcm header: salt (16B) || rs (4B uint32BE = 4096) || idlen (1B = 65) || keyid (65B asPublic)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted]);
}

function isPrivateOrLocalIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean === "localhost.localdomain" ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".localhost") ||
    clean === "metadata.google.internal" ||
    clean === "metadata"
  ) {
    return true;
  }
  // Reject integer/hex/octal obfuscated IPs (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(clean)) return true;

  // IPv4 literal check
  const ipv4Match = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b, c, d] = ipv4Match.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // AWS/GCP/Render metadata & link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  // IPv6 literal check
  if (clean.includes(":")) {
    if (
      clean === "::" ||
      clean === "::1" ||
      clean.startsWith("fe80:") ||
      clean.startsWith("fc") ||
      clean.startsWith("fd") ||
      clean.startsWith("::ffff:127.") ||
      clean.startsWith("::ffff:10.") ||
      clean.startsWith("::ffff:192.168.") ||
      clean.startsWith("::ffff:169.254.") ||
      /^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(clean) ||
      /^::ffff:7f/i.test(clean)
    ) {
      return true;
    }
    return true; // Reject raw IPv6 literals for push endpoints (legitimate browser push services use HTTPS hostnames)
  }

  // Require at least one dot in public hostname
  if (!clean.includes(".")) return true;
  return false;
}

/**
 * Validates that a Web Push subscription endpoint is a safe public HTTPS URL (prevents SSRF).
 */
export function validatePushEndpointUrl(
  endpoint: string
): { ok: true; url: string; error?: string } | { ok: false; url?: string; error: string } {
  const trimmed = String(endpoint || "").trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, error: "Endpoint Web Push vacío o demasiado largo." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL de endpoint Web Push inválida." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "El endpoint Web Push debe usar HTTPS." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "El endpoint Web Push no puede contener credenciales embebidas." };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, error: "Puerto no permitido en endpoint Web Push (solo 443)." };
  }
  if (isPrivateOrLocalIp(parsed.hostname)) {
    return { ok: false, error: "Host local o privado bloqueado en endpoint Web Push." };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Dispatches an encrypted RFC 8291/8292 Web Push notification to a browser/PWA endpoint.
 */
export async function sendWebPushMessage(
  target: WebPushTarget,
  payloadObj: { title: string; body: string; url?: string },
  vapid: VapidKeys,
  timeoutMs = 5000
): Promise<{ ok: boolean; status: number; expired: boolean }> {
  const validEp = validatePushEndpointUrl(target.endpoint);
  if (!validEp.ok) {
    throw new Error(validEp.error);
  }
  const bodyBuf = encryptWebPushPayload(JSON.stringify(payloadObj), target.p256dh, target.auth);
  const authHeader = createVapidAuthorizationHeader(validEp.url, vapid);
  const resp = await fetch(validEp.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: "86400",
      Urgency: "high",
    },
    body: new Uint8Array(bodyBuf),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    ok: resp.status >= 200 && resp.status < 300,
    status: resp.status,
    expired: resp.status === 404 || resp.status === 410,
  };
}
