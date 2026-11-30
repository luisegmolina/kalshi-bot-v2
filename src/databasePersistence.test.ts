import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {
  authenticateUser,
  createUser,
  deleteUserCompletely,
  flushDbToDisk,
  flushMlDatasetToDisk,
  getConfig,
  getMemoryDiagnostics,
  getMlDatasetFilePath,
  getMlDatasetQualityReport,
  getMlDatasetRecordsReadonly,
  getPersistenceDiagnostics,
  initDb,
  listUsers,
  recordMlDatasetSnapshot,
  resetInMemoryDbForTest,
  saveConfig,
  savePosition,
  setPersistPathForTest,
} from "./database.js";
import { KalshiClient } from "./kalshiClient.js";

function withTempDbDir(fn: (dbFile: string, dir: string) => void): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kalshi-db-test-"));
  const dbFile = path.join(tmpDir, "kalshi-state.json");
  try {
    setPersistPathForTest(dbFile);
    resetInMemoryDbForTest();
    fn(dbFile, tmpDir);
  } finally {
    setPersistPathForTest(null);
    resetInMemoryDbForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("users and encrypted Kalshi API keys survive restart and SECRET_KEY/ADMIN_PASS rotation", () => {
  const prevEnc = process.env.ENCRYPTION_KEY;
  const prevSec = process.env.SECRET_KEY;
  const prevAdminPass = process.env.ADMIN_PASS;
  delete process.env.ENCRYPTION_KEY;
  process.env.SECRET_KEY = "initial-render-secret-1";
  process.env.ADMIN_PASS = "initial-admin-pass-1";

  try {
    withTempDbDir((dbFile) => {
      initDb();
      const user = createUser("trader@example.com", "StrongPass123!", "user", "monthly", 30);
      assert.ok(user);
      saveConfig(
        {
          mode: "live",
          api_key_id: "kalshi-key-uuid-1234",
          private_key_pem: "-----BEGIN PRIVATE KEY-----\nTEST_KEY_DATA\n-----END PRIVATE KEY-----",
        },
        user.id
      );

      assert.equal(fs.existsSync(dbFile), true);
      assert.equal(fs.existsSync(path.join(path.dirname(dbFile), ".kalshi-master.key")), true);

      // Simulate container restart WITH rotated SECRET_KEY and ADMIN_PASS
      process.env.SECRET_KEY = "rotated-render-secret-2";
      process.env.ADMIN_PASS = "rotated-admin-pass-2";
      resetInMemoryDbForTest();
      initDb();

      const authed = authenticateUser("trader@example.com", "StrongPass123!");
      assert.ok(authed);
      const restoredCfg = getConfig(authed.id);
      assert.equal(restoredCfg.mode, "live");
      assert.equal(restoredCfg.api_key_id, "kalshi-key-uuid-1234");
      assert.equal(restoredCfg.private_key_pem, "-----BEGIN PRIVATE KEY-----\nTEST_KEY_DATA\n-----END PRIVATE KEY-----");

      const diag = getPersistenceDiagnostics();
      assert.equal(diag.writable, true);
      assert.equal(diag.file_exists, true);
      assert.equal(diag.backup_exists, true);
      assert.equal(diag.users_count, 2);
      assert.equal(diag.configured_keys_count, 1);
    });
  } finally {
    if (prevEnc === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEnc;
    if (prevSec === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = prevSec;
    if (prevAdminPass === undefined) delete process.env.ADMIN_PASS;
    else process.env.ADMIN_PASS = prevAdminPass;
  }
});

test("corrupt primary kalshi-state.json automatically recovers users and keys from .bak", () => {
  withTempDbDir((dbFile) => {
    initDb();
    const user = createUser("backup@example.com", "BackupPass123!", "user", "lifetime", 0);
    assert.ok(user);
    saveConfig(
      {
        api_key_id: "kalshi-bak-key",
        private_key_pem: "-----BEGIN PRIVATE KEY-----\nBAK_PEM\n-----END PRIVATE KEY-----",
      },
      user.id
    );
    // One more write ensures .bak contains the user + Kalshi API key
    saveConfig({ max_daily_spend_usd: 250 }, user.id);
    assert.equal(fs.existsSync(`${dbFile}.bak`), true);

    // Corrupt primary file (simulating mid-write crash or truncated disk file)
    fs.writeFileSync(dbFile, "{truncated-json", "utf8");

    resetInMemoryDbForTest();
    initDb();

    const users = listUsers();
    assert.ok(users.some((u) => u.email === "backup@example.com"));
    const cfg = getConfig(user.id);
    assert.equal(cfg.api_key_id, "kalshi-bak-key");
    assert.equal(cfg.private_key_pem, "-----BEGIN PRIVATE KEY-----\nBAK_PEM\n-----END PRIVATE KEY-----");
  });
});

test("corrupt primary + missing backup quarantines file and refuses to overwrite with empty DB", () => {
  withTempDbDir((dbFile, dir) => {
    fs.writeFileSync(dbFile, "{corrupt-unreadable", "utf8");

    initDb();

    // Primary file must NOT be overwritten with an empty admin-only JSON
    assert.equal(fs.readFileSync(dbFile, "utf8"), "{corrupt-unreadable");
    const files = fs.readdirSync(dir);
    assert.ok(files.some((f) => f.startsWith("kalshi-state.json.corrupt-")));
    const diag = getPersistenceDiagnostics();
    assert.equal(diag.writable, false);
    assert.ok(diag.warning && diag.warning.includes("Corrupt state file"));
  });
});

test("async position persistence cannot replace a newer synchronous config snapshot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kalshi-db-race-test-"));
  const dbFile = path.join(tmpDir, "kalshi-state.json");
  const fsPromises = fs.promises as any;
  const originalOpen = fsPromises.open;
  let markWriteStarted!: () => void;
  let releaseWrite!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    markWriteStarted = resolve;
  });
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let delayedFirstWrite = false;

  try {
    setPersistPathForTest(dbFile);
    resetInMemoryDbForTest();
    initDb();
    fsPromises.open = async (...args: any[]) => {
      const handle = await originalOpen.apply(fsPromises, args);
      if (!delayedFirstWrite && String(args[0]).endsWith(".async.tmp")) {
        delayedFirstWrite = true;
        return {
          writeFile: async (...writeArgs: any[]) => {
            await handle.writeFile(...writeArgs);
            markWriteStarted();
            await writeGate;
          },
          sync: (...syncArgs: any[]) => handle.sync(...syncArgs),
          close: () => handle.close(),
        };
      }
      return handle;
    };

    savePosition("demo", "KXBTC15M-RACE", "yes", 52, 4);
    let startTimer: NodeJS.Timeout;
    await Promise.race([
      writeStarted,
      new Promise<never>((_, reject) => {
        startTimer = setTimeout(() => reject(new Error("Async persistence did not start")), 3000);
      }),
    ]);
    clearTimeout(startTimer!);

    saveConfig({ max_daily_spend_usd: 123 }, 1);
    releaseWrite();

    const deadline = Date.now() + 3000;
    const asyncTempPath = `${dbFile}.${process.pid}.async.tmp`;
    while (fs.existsSync(asyncTempPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(fs.existsSync(asyncTempPath), false, "the asynchronous write should finish");
    const persistedSnapshot = JSON.parse(fs.readFileSync(dbFile, "utf8"));

    assert.ok(
      persistedSnapshot.configs?.some((cfg: any) => cfg.user_id === 1 && cfg.max_daily_spend_usd === 123),
      "the newer synchronous config write must remain in the final snapshot"
    );
    assert.ok(
      persistedSnapshot.positions?.some(([, position]: any[]) => position.ticker === "KXBTC15M-RACE"),
      "the asynchronous position write must also reach the final snapshot"
    );
  } finally {
    releaseWrite();
    fsPromises.open = originalOpen;
    setPersistPathForTest(null);
    resetInMemoryDbForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeMlSnapshotInput(overrides: Partial<Parameters<typeof recordMlDatasetSnapshot>[0]> = {}) {
  return {
    ticker: "KXBTC15M-26NOV301800-T95000",
    series_ticker: "KXBTC15M",
    round_id: "KXBTC15M-26NOV301800-T95000",
    phase_bucket: "early" as const,
    close_time: "2026-11-30T18:00:00.000Z",
    captured_at: "2026-11-30T17:48:00.000Z",
    target_price: 95000,
    yes_is_above: true,
    spot_price: 95120,
    features: new Array(14).fill(0.1),
    model_probs: {
      ensemble: 0.62,
      gbm_classic: 0.61,
      parkinson_drift: 0.63,
      student_t_jumps: 0.6,
      mean_reversion_ou: 0.62,
    },
    bot_decision: "wait",
    seconds_left: 720,
    quotes: { yes_bid: 55, yes_ask: 58, no_bid: 42, no_ask: 45 },
    quote_source: "orderbook",
    ...overrides,
  };
}

test("ML dataset persists via streaming NDJSON, skips sync ML flush on routine flushDbToDisk, and survives restart + truncated line + legacy JSON migration", () => {
  withTempDbDir((dbFile, dir) => {
    initDb();
    const s1 = recordMlDatasetSnapshot(makeMlSnapshotInput({ phase_bucket: "early" }));
    assert.equal(s1.inserted, true);
    const s2 = recordMlDatasetSnapshot(
      makeMlSnapshotInput({
        phase_bucket: "late",
        captured_at: "2026-11-30T17:59:10.000Z",
        seconds_left: 50,
      })
    );
    assert.equal(s2.inserted, true);
    assert.equal(s2.record.round_sequence, 2);

    const ndjsonPath = getMlDatasetFilePath()!;
    assert.ok(ndjsonPath.endsWith("kalshi-ml-dataset.ndjson"));

    // Routine flushDbToDisk() must NOT synchronously write the ML NDJSON file
    assert.equal(fs.existsSync(ndjsonPath), false);
    flushDbToDisk();
    assert.equal(fs.existsSync(ndjsonPath), false);

    // Shutdown flushDbToDisk({ includeMlDataset: true }) writes NDJSON
    flushDbToDisk({ includeMlDataset: true });
    assert.equal(fs.existsSync(ndjsonPath), true);
    const lines = fs.readFileSync(ndjsonPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 3, "header meta line + 2 record lines");
    assert.equal(JSON.parse(lines[0]).__meta, true);

    // Truncated trailing line must be ignored gracefully without losing prior records
    fs.appendFileSync(ndjsonPath, '{"id":999,"ticker":"KXBTC15M-TRUNCATED', "utf8");
    resetInMemoryDbForTest();
    initDb();
    assert.equal(getMlDatasetRecordsReadonly().length, 2);

    // Corrupt primary NDJSON falls back to .ndjson.bak
    flushMlDatasetToDisk(); // creates .bak from previous file
    fs.writeFileSync(ndjsonPath, "{not-valid-ndjson-at-all", "utf8");
    resetInMemoryDbForTest();
    initDb();
    assert.equal(getMlDatasetRecordsReadonly().length, 2);

    // Legacy kalshi-ml-dataset.json migration when no NDJSON files exist
    fs.rmSync(ndjsonPath, { force: true });
    fs.rmSync(`${ndjsonPath}.bak`, { force: true });
    const legacyPath = path.join(dir, "kalshi-ml-dataset.json");
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({ version: 1, nextMlSnapshotId: 50, mlDataset: [s1.record] }),
      "utf8"
    );
    resetInMemoryDbForTest();
    initDb();
    assert.equal(getMlDatasetRecordsReadonly().length, 1);
    assert.equal(getMlDatasetRecordsReadonly()[0].ticker, s1.record.ticker);
    assert.ok(fs.existsSync(dbFile));
  });
});

test("hydrated BotConfig cache returns isolated clones and invalidates on saveConfig and deleteUserCompletely", () => {
  withTempDbDir(() => {
    initDb();
    const user = createUser("cachetest@example.com", "StrongPass123!", "user", "monthly", 30)!;
    saveConfig(
      {
        mode: "demo",
        demo_api_key_id: "key-v1",
        demo_private_key_pem: "-----BEGIN PRIVATE KEY-----\nV1\n-----END PRIVATE KEY-----",
        max_daily_spend_usd: 111,
      },
      user.id
    );

    const first = getConfig(user.id);
    assert.equal(first.max_daily_spend_usd, 111);
    assert.equal(first.api_key_id, "key-v1");
    // Mutating caller's returned array must NOT pollute the internal cache
    first.enabled_series.push("KXFAKE15M");
    const second = getConfig(user.id);
    assert.equal(second.enabled_series.includes("KXFAKE15M"), false);

    // Updating config invalidates cache immediately
    saveConfig({ max_daily_spend_usd: 222, demo_api_key_id: "key-v2" }, user.id);
    const updated = getConfig(user.id);
    assert.equal(updated.max_daily_spend_usd, 222);
    assert.equal(updated.api_key_id, "key-v2");

    // Deleting user clears cached config
    assert.equal(deleteUserCompletely(user.id), true);
    const afterDelete = getConfig(user.id);
    assert.notEqual(afterDelete.api_key_id, "key-v2");
  });
});

test("O(1) mlRoundIndex preserves invalid->valid early upgrade, late throttling, round_sequence, and memory diagnostics", () => {
  resetInMemoryDbForTest();
  // Insert invalid early snapshot first
  const inv = recordMlDatasetSnapshot(
    makeMlSnapshotInput({
      phase_bucket: "early",
      quotes: { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null },
    })
  );
  assert.equal(inv.inserted, true);
  assert.equal(inv.record.price_valid, false);
  assert.equal(inv.record.round_sequence, 1);

  // Upgrade same early snapshot in-place when valid quotes arrive
  const upgraded = recordMlDatasetSnapshot(
    makeMlSnapshotInput({
      phase_bucket: "early",
      captured_at: "2026-11-30T17:48:30.000Z",
      quotes: { yes_bid: 55, yes_ask: 58, no_bid: 42, no_ask: 45 },
    })
  );
  assert.equal(upgraded.inserted, true);
  assert.equal(upgraded.record.price_valid, true);
  assert.equal(upgraded.record.id, inv.record.id);
  assert.equal(upgraded.record.round_sequence, 1);
  assert.equal(getMlDatasetRecordsReadonly().length, 1);

  // Second valid early snapshot is deduped
  const dupEarly = recordMlDatasetSnapshot(
    makeMlSnapshotInput({
      phase_bucket: "early",
      captured_at: "2026-11-30T17:49:00.000Z",
    })
  );
  assert.equal(dupEarly.inserted, false);

  // Late snapshots throttle at 5s and increment round_sequence
  const late1 = recordMlDatasetSnapshot(
    makeMlSnapshotInput({
      phase_bucket: "late",
      captured_at: "2026-11-30T17:59:10.000Z",
      seconds_left: 50,
    })
  );
  assert.equal(late1.inserted, true);
  assert.equal(late1.record.round_sequence, 2);

  const lateTooSoon = recordMlDatasetSnapshot(
    makeMlSnapshotInput({
      phase_bucket: "late",
      captured_at: "2026-11-30T17:59:12.000Z",
      seconds_left: 48,
    })
  );
  assert.equal(lateTooSoon.inserted, false);

  const late2 = recordMlDatasetSnapshot(
    makeMlSnapshotInput({
      phase_bucket: "late",
      captured_at: "2026-11-30T17:59:16.000Z",
      seconds_left: 44,
    })
  );
  assert.equal(late2.inserted, true);
  assert.equal(late2.record.round_sequence, 3);

  // Versioned quality report cache + memory diagnostics work cleanly
  const q1 = getMlDatasetQualityReport();
  const q2 = getMlDatasetQualityReport();
  assert.strictEqual(q1, q2, "repeated unparameterized quality report calls within TTL should hit cache");
  const mem = getMemoryDiagnostics();
  assert.ok(mem.rss_mb > 0 && mem.heap_used_mb > 0);
  assert.equal(mem.collections.ml_dataset_records, 3);
  assert.equal(mem.collections.ml_round_index_entries, 1);
});

test("KalshiClient.orderbookCache stays strictly bounded on the WebSocket hot path", async () => {
  const client = new KalshiClient("", "", "demo");
  const now = Date.now();
  (client as any).wsStream = {
    getBookSummary: (tk: string) => ({
      ticker: tk,
      updated_at_ms: now,
      yes_levels: [[55, 10]],
      no_levels: [[42, 10]],
      yes_bid: 55,
      no_bid: 42,
      yes_ask: 58,
      no_ask: 45,
    }),
  };

  for (let i = 0; i < 140; i++) {
    const res = await client.getLiveOrderbookSummaryFast(`KXBTC15M-WS-${i}`, 3);
    assert.equal(res.source, "ws");
  }
  const cacheSize = ((client as any).orderbookCache as Map<string, unknown>).size;
  assert.ok(cacheSize <= 80, `Expected orderbookCache to be capped <= 80, got ${cacheSize}`);
});
