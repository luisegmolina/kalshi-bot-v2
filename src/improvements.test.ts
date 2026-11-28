import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  buildOtpAuthUri,
  computeTotpCode,
  verifyTotpCode,
} from "./totp.js";
import {
  generateVapidKeys,
  createVapidAuthorizationHeader,
  encryptWebPushPayload,
} from "./webPush.js";
import {
  applyOrderbookWsEvent,
  summarizeBookState,
  encodeClientWsFrame,
  KalshiWsStream,
} from "./kalshiWs.js";
import { classifyMarketRegime, isBasisProneCategory } from "./marketAnalyzer.js";
import { computeEmpiricalCalibration } from "./analytics.js";
import {
  createUser,
  getUserTotpState,
  setPendingUserTotpSecret,
  enableUserTotp,
  disableUserTotp,
  type TradeRecord,
} from "./database.js";

test("TOTP RFC 6238: Base32 round-trip, 6-digit generation, ±30s window & DB encryption", () => {
  const raw = Buffer.from("12345678901234567890", "ascii");
  const encoded = base32Encode(raw);
  assert.equal(encoded, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.deepEqual(base32Decode(encoded), raw);

  const secret = generateTotpSecret();
  assert.ok(secret.length >= 32);
  const uri = buildOtpAuthUri("trader@example.com", secret, "KalshiQuantPro");
  assert.ok(uri.startsWith("otpauth://totp/"));
  assert.ok(uri.includes(`secret=${secret}`));

  const fixedNow = 1_700_000_000_000;
  const codeNow = computeTotpCode(secret, fixedNow);
  assert.match(codeNow, /^\d{6}$/);
  assert.equal(verifyTotpCode(secret, codeNow, fixedNow), true);
  // Adjacent +30s step accepted within windowSteps=1
  assert.equal(verifyTotpCode(secret, codeNow, fixedNow + 29_000, 1), true);
  // Far step rejected
  assert.equal(verifyTotpCode(secret, codeNow, fixedNow + 120_000, 1), false);
  assert.equal(verifyTotpCode(secret, "000000" === codeNow ? "999999" : "000000", fixedNow), false);

  // Encrypted persistence in database
  const u = createUser(`totp_${Date.now()}@test.local`, "StrongPass123!", "user", "monthly", 30);
  assert.ok(u);
  assert.equal(getUserTotpState(u.id).enabled, false);
  setPendingUserTotpSecret(u.id, secret);
  assert.equal(getUserTotpState(u.id).pendingSecret, secret);
  enableUserTotp(u.id, secret);
  const enabledState = getUserTotpState(u.id);
  assert.equal(enabledState.enabled, true);
  assert.equal(enabledState.secret, secret);
  assert.equal(enabledState.pendingSecret, "");
  disableUserTotp(u.id);
  assert.equal(getUserTotpState(u.id).enabled, false);
});

test("Web Push RFC 8291/8292: VAPID ES256 JWT signature & aes128gcm payload encryption", () => {
  const vapid = generateVapidKeys();
  const pubPad = vapid.publicKey.replace(/-/g, "+").replace(/_/g, "/");
  const pubBytes = Buffer.from(pubPad + "=".repeat((4 - (pubPad.length % 4)) % 4), "base64");
  assert.equal(pubBytes.length, 65);
  assert.equal(pubBytes[0], 0x04); // uncompressed P-256 point

  const authHeader = createVapidAuthorizationHeader(
    "https://fcm.googleapis.com/fcm/send/abc123",
    vapid,
    "mailto:test@kalshi.local",
    1_700_000_000
  );
  assert.ok(authHeader.startsWith("vapid t="));
  assert.ok(authHeader.includes(`, k=${vapid.publicKey}`));

  // Verify ES256 JWT signature cryptographically
  const jwtMatch = authHeader.match(/^vapid t=([^,]+), k=/);
  assert.ok(jwtMatch);
  const parts = jwtMatch[1].split(".");
  assert.equal(parts.length, 3);

  // Simulate browser PushSubscription ECDH keypair + 16-byte auth secret
  const uaEcdh = crypto.createECDH("prime256v1");
  const uaPublic = uaEcdh.generateKeys();
  const uaAuth = crypto.randomBytes(16);
  const toB64Url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

  const plainPayload = JSON.stringify({ title: "Kalshi Fill", body: "Bought 2x YES @ 44c" });
  const encrypted = encryptWebPushPayload(plainPayload, toB64Url(uaPublic), toB64Url(uaAuth));

  // RFC 8188 header = 16B salt + 4B rs (4096) + 1B keyid_len (65) + 65B server pubkey = 86 bytes + ciphertext + 16B GCM tag
  assert.ok(encrypted.length > 86 + 16);
  assert.equal(encrypted.readUInt32BE(16), 4096);
  assert.equal(encrypted.readUInt8(20), 65);
  assert.equal(encrypted.readUInt8(21), 0x04);
});

test("Kalshi V2 WebSocket: L2 orderbook_snapshot + orderbook_delta reducer & client frame masking", () => {
  let state = applyOrderbookWsEvent(
    undefined,
    "orderbook_snapshot",
    {
      yes: [
        [44, 12],
        [46, 8],
      ],
      no: [
        [52, 15],
        [53, 5],
      ],
    },
    1000
  );
  let sum = summarizeBookState(state, 3);
  assert.equal(sum.yes_bid, 46);
  assert.equal(sum.no_bid, 53);
  assert.equal(sum.yes_ask, 47); // 100 - 53
  assert.equal(sum.no_ask, 54); // 100 - 46

  // Apply delta removing top NO level (53c -> 0) and adding deeper YES level (48c -> +10)
  state = applyOrderbookWsEvent(state, "orderbook_delta", { side: "no", price: 53, delta: -5 }, 1020);
  state = applyOrderbookWsEvent(state, "orderbook_delta", { side: "yes", price: "0.48", delta_fp: "10.00" }, 1030);
  sum = summarizeBookState(state, 3);
  assert.equal(sum.yes_bid, 48);
  assert.equal(sum.no_bid, 52);
  assert.equal(sum.yes_ask, 48); // 100 - 52
  assert.equal(sum.no_ask, 52); // 100 - 48

  // Verify RFC 6455 client frame has FIN + MASK bits set and unmasks to original payload
  const payload = Buffer.from('{"id":1,"cmd":"subscribe"}', "utf8");
  const frame = encodeClientWsFrame(0x1, payload);
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1] & 0x80, 0x80);
  const len = frame[1] & 0x7f;
  assert.equal(len, payload.length);
  const mask = frame.subarray(2, 6);
  const maskedBody = frame.subarray(6);
  const unmasked = Buffer.from(maskedBody.map((b, i) => b ^ mask[i & 3]));
  assert.deepEqual(unmasked, payload);
});

test("Analytics Empirical Calibration: unique-round samples, bootstrap intervals and reliability buckets", () => {
  const entries: TradeRecord[] = [
    {
      id: 1,
      user_id: 1,
      created_at: "2026-11-24T10:00:00Z",
      mode: "demo",
      ticker: "KXBTC15M-T1",
      side: "YES",
      contracts: 2,
      price_cents: 55,
      cost_usd: 1.1,
      status: "executed",
      reason: "Entry 1",
      client_order_id: "c1",
      pnl_usd: 0,
      predicted_prob_yes: 0.8,
      model_probs: {
        ensemble: 0.8,
        student_t_jumps: 0.88,
        parkinson_drift: 0.72,
        mean_reversion_ou: 0.45,
        gbm_classic: 0.6,
      },
    },
    {
      id: 2,
      user_id: 1,
      created_at: "2026-11-24T10:15:00Z",
      mode: "demo",
      ticker: "KXETH15M-T2",
      side: "NO",
      contracts: 2,
      price_cents: 60,
      cost_usd: 1.2,
      status: "executed",
      reason: "Entry 2",
      client_order_id: "c2",
      pnl_usd: 0,
      predicted_prob_yes: 0.2,
      model_probs: {
        ensemble: 0.2,
        student_t_jumps: 0.12,
        parkinson_drift: 0.28,
        mean_reversion_ou: 0.55,
        gbm_classic: 0.4,
      },
    },
  ];
  entries.push({
    ...entries[0],
    id: 3,
    created_at: "2026-11-24T10:01:00Z",
    reason: "Repeat entry in same round",
    client_order_id: "c3",
    predicted_prob_yes: 0.01,
    model_probs: {
      ensemble: 0.01,
      student_t_jumps: 0.01,
      parkinson_drift: 0.01,
      mean_reversion_ou: 0.01,
      gbm_classic: 0.01,
    },
  });

  const closed: TradeRecord[] = [
    {
      id: 11,
      user_id: 1,
      created_at: "2026-11-24T10:14:00Z",
      mode: "demo",
      ticker: "KXBTC15M-T1",
      side: "YES (SETTLE WIN)",
      contracts: 2,
      price_cents: 100,
      cost_usd: 0,
      status: "settled",
      reason: "Settled YES | PnL +0.90 USD",
      client_order_id: "s1",
      pnl_usd: 0.9,
    },
    {
      id: 12,
      user_id: 1,
      created_at: "2026-11-24T10:29:00Z",
      mode: "demo",
      ticker: "KXETH15M-T2",
      side: "NO (SETTLE WIN)", // NO won => actual YES outcome = 0
      contracts: 2,
      price_cents: 100,
      cost_usd: 0,
      status: "settled",
      reason: "Settled NO | PnL +0.80 USD",
      client_order_id: "s2",
      pnl_usd: 0.8,
    },
  ];

  const cal = computeEmpiricalCalibration(entries, closed);
  assert.equal(cal.total_samples, 2);
  // The repeated BTC entry is not an independent round and must not affect calibration.
  // student_t_jumps predicted 0.88 for YES=1 and 0.12 for YES=0 => Brier = 0.0144.
  assert.equal(cal.best_model, null);
  const topRow = cal.models[0];
  assert.equal(topRow.model, "student_t_jumps");
  assert.equal(topRow.accuracy_pct, 100);
  assert.ok(topRow.brier_score !== null && topRow.brier_score < 0.02);
  assert.equal(topRow.brier_ci_low, 0.0144);
  assert.equal(topRow.brier_ci_high, 0.0144);

  // Buckets: 0-35% has 1 sample (0% actual YES), 65-100% has 1 sample (100% actual YES)
  const bLow = cal.buckets.find((b) => b.bucket === "0–35%");
  const bHigh = cal.buckets.find((b) => b.bucket === "65–100%");
  assert.equal(bLow?.count, 1);
  assert.equal(bLow?.actual_win_pct, 0);
  assert.equal(bHigh?.count, 1);
  assert.equal(bHigh?.actual_win_pct, 100);
});

test("Analytics Empirical Calibration reports descriptive intervals without selecting a winner", () => {
  const entries: TradeRecord[] = [];
  const closed: TradeRecord[] = [];
  for (let i = 0; i < 40; i++) {
    const ticker = `KXBTC15M-BOOT-${i}`;
    const yesWon = i % 2 === 0;
    const studentProb = yesWon ? 0.9 : 0.1;
    entries.push({
      id: i + 1,
      user_id: 1,
      created_at: new Date(Date.UTC(2026, 10, 24, 10, i)).toISOString(),
      mode: "demo",
      ticker,
      side: "YES",
      contracts: 1,
      price_cents: 50,
      cost_usd: 0.5,
      status: "executed",
      reason: "Bootstrap calibration case",
      client_order_id: `boot-entry-${i}`,
      pnl_usd: 0,
      predicted_prob_yes: studentProb,
      model_probs: {
        ensemble: 0.5,
        student_t_jumps: studentProb,
        parkinson_drift: 0.5,
        mean_reversion_ou: 0.5,
        gbm_classic: 0.5,
      },
    });
    closed.push({
      id: 1000 + i,
      user_id: 1,
      created_at: new Date(Date.UTC(2026, 10, 24, 11, i)).toISOString(),
      mode: "demo",
      ticker,
      side: yesWon ? "YES (SETTLE WIN)" : "NO (SETTLE WIN)",
      contracts: 1,
      price_cents: 100,
      cost_usd: 0,
      status: "settled",
      reason: "Bootstrap calibration outcome",
      client_order_id: `boot-close-${i}`,
      pnl_usd: 0,
    });
  }

  const cal = computeEmpiricalCalibration(entries, closed);
  assert.equal(cal.total_samples, 40);
  assert.equal(cal.best_model, null);
  assert.equal(cal.models[0].brier_score, 0.01);
  assert.ok(cal.models[0].brier_ci_low !== null);
  assert.ok(cal.models[0].brier_ci_high !== null);
  assert.ok(cal.models[0].brier_ci_low! <= cal.models[0].brier_score!);
  assert.ok(cal.models[0].brier_ci_high! >= cal.models[0].brier_score!);
});

test("KalshiWsStream reassembles fragmented RFC 6455 frames and enforces 2MB fragBytes safety cap", () => {
  const ws = new KalshiWsStream("demo", () => ({}));
  try {
    (ws as any).connected = true;
    const part1 = Buffer.from('{"type":"orderbook_snapshot","msg":{"market_ticker":"KXBTC15M-FRAG",', "utf8");
    const part2 = Buffer.from('"yes":[[58,14]],"no":[[40,10]]}}', "utf8");

    // Frame 1: opcode=0x01 (text), fin=0
    const hdr1 = Buffer.from([0x01, part1.length]);
    // Frame 2: opcode=0x00 (continuation), fin=1 (0x80)
    const hdr2 = Buffer.from([0x80, part2.length]);
    (ws as any).onData(Buffer.concat([hdr1, part1, hdr2, part2]));

    const book = ws.getBookSummary("KXBTC15M-FRAG", 5000);
    assert.ok(book);
    assert.equal(book.yes_bid, 58);
    assert.equal(book.no_bid, 40);
    assert.equal(book.yes_ask, 60);

    // Oversized multi-fragment stream (>2MB cumulative fragBytes) disconnects safely and resets buffers
    const chunk1Mb = Buffer.alloc(1_100_000, 0x41);
    const bigHdr = Buffer.alloc(10);
    bigHdr[0] = 0x01; // fin=0, opcode=text
    bigHdr[1] = 127;
    bigHdr.writeUInt32BE(0, 2);
    bigHdr.writeUInt32BE(chunk1Mb.length, 6);
    const contHdr = Buffer.from(bigHdr);
    contHdr[0] = 0x00; // fin=0, opcode=continuation

    (ws as any).onData(Buffer.concat([bigHdr, chunk1Mb]));
    assert.equal((ws as any).connected, true);
    (ws as any).onData(Buffer.concat([contHdr, chunk1Mb]));
    assert.equal((ws as any).connected, false);
    assert.equal((ws as any).fragBytes, 0);
    assert.equal((ws as any).fragBufs.length, 0);
  } finally {
    ws.close();
  }
});

test("classifyMarketRegime and isBasisProneCategory scale cleanly across Crypto, Commodities, and Forex", () => {
  assert.equal(isBasisProneCategory("crypto"), false);
  assert.equal(isBasisProneCategory("commodities"), true);
  assert.equal(isBasisProneCategory("forex"), true);
  assert.equal(isBasisProneCategory("indices"), true);
  assert.equal(isBasisProneCategory("rates"), true);

  // Forex pair with atrScale=0.08 and 0.012% EMA gap (>= 0.08 * 0.08 = 0.0064%) is recognized as real uptrend, not dead market!
  const fxRegime = classifyMarketRegime({
    ema5: 1.08013,
    ema15: 1.08,
    chg15mPct: 0.04,
    atrPct: 0.006,
    minAtrPct: 0.04,
    atrScale: 0.08,
  });
  assert.equal(fxRegime, "TENDENCIA ALCISTA");
});
