import crypto from "crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = String(input || "")
    .toUpperCase()
    .replace(/=+$/g, "")
    .replace(/[\s-]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Generates a cryptographically strong 20-byte (160-bit) Base32 secret for RFC 6238 TOTP.
 */
export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(crypto.randomBytes(byteLength));
}

export function buildOtpAuthUri(email: string, secret: string, issuer = "KalshiQuantPro"): string {
  const cleanIssuer = encodeURIComponent(issuer);
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${cleanIssuer}&algorithm=SHA1&digits=6&period=30`;
}

/**
 * Computes the 6-digit RFC 6238 TOTP code for a given timestamp (ms).
 */
export function computeTotpCode(secretBase32: string, timestampMs = Date.now(), periodSec = 30): string {
  const key = base32Decode(secretBase32);
  if (!key.length) return "";
  const counter = Math.floor(timestampMs / 1000 / periodSec);
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const otp = binary % 1_000_000;
  return String(otp).padStart(6, "0");
}

/**
 * Verifies a user-supplied 6-digit TOTP code within ±window steps (default ±30s) using constant-time comparison.
 */
export function verifyTotpCode(
  secretBase32: string,
  codeRaw: string,
  timestampMs = Date.now(),
  windowSteps = 1
): boolean {
  const cleanCode = String(codeRaw || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanCode) || !secretBase32) return false;
  const codeBuf = Buffer.from(cleanCode, "utf8");
  for (let w = -windowSteps; w <= windowSteps; w++) {
    const candidate = computeTotpCode(secretBase32, timestampMs + w * 30_000);
    if (candidate.length === 6) {
      const candBuf = Buffer.from(candidate, "utf8");
      if (crypto.timingSafeEqual(codeBuf, candBuf)) {
        return true;
      }
    }
  }
  return false;
}
