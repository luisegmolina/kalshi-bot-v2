import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {
  authenticateUser,
  createUser,
  getConfig,
  getPersistenceDiagnostics,
  initDb,
  listUsers,
  resetInMemoryDbForTest,
  saveConfig,
  setPersistPathForTest,
} from "./database.js";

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
