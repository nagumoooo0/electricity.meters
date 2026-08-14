// db.js
// SQLite storage. One file, no server. Mirrors how the Mia backend stores data.
//
// On Railway: mount a volume and set DB_PATH=/data/power.db so data survives restarts.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const DB_PATH = process.env.DB_PATH || "./data/power.db";
export { DB_PATH };
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS owners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT UNIQUE NOT NULL,
  pass_hash   TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,              -- "Room 1", "Kamar A", etc.
  tuya_device_id  TEXT,                       -- the Tuya breaker/meter device id
  switch_code     TEXT NOT NULL DEFAULT 'switch',              -- DP code that turns the relay on/off
  energy_code     TEXT NOT NULL DEFAULT 'forward_energy_total',-- DP code for cumulative energy
  energy_divisor  REAL NOT NULL DEFAULT 100,  -- raw reading -> kWh (most meters report in 0.01 kWh)
  price_per_kwh   REAL NOT NULL DEFAULT 1500, -- IDR charged per kWh
  balance_kwh     REAL NOT NULL DEFAULT 0,    -- remaining prepaid electricity
  last_reading    REAL,                       -- last cumulative reading we saw (raw)
  is_on           INTEGER NOT NULL DEFAULT 1, -- 1 = relay should be ON
  status          TEXT NOT NULL DEFAULT 'ok', -- ok | low | out
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenants (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id         INTEGER NOT NULL,
  name            TEXT NOT NULL,
  username        TEXT UNIQUE NOT NULL,
  access_hash     TEXT NOT NULL,              -- hashed login code
  rental_start    TEXT NOT NULL,
  rental_end      TEXT NOT NULL,              -- ISO date; duration control uses this
  status          TEXT NOT NULL DEFAULT 'active', -- active | expired
  created_at      TEXT NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id)
);

CREATE TABLE IF NOT EXISTS transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id     INTEGER NOT NULL,
  tenant_id   INTEGER,
  type        TEXT NOT NULL,        -- topup | add | adjust
  idr_amount  REAL,
  kwh_amount  REAL NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS consumption_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id     INTEGER NOT NULL,
  kwh_used    REAL NOT NULL,
  balance_kwh REAL NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rent_payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   INTEGER NOT NULL,
  room_id     INTEGER NOT NULL,
  owner_id    INTEGER,
  period      TEXT NOT NULL,            -- billing month, e.g. '2026-06'
  amount      REAL NOT NULL,
  note        TEXT,
  paid_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id      INTEGER,
  room_id       INTEGER,
  tenant_id     INTEGER,
  kind          TEXT NOT NULL DEFAULT 'electricity', -- electricity | rent
  amount        REAL NOT NULL,                       -- IDR the tenant says they paid
  period        TEXT,                                -- for rent (YYYY-MM)
  proof_image   TEXT,                                -- base64 data URL of the bukti bayar
  note          TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',     -- pending | approved | rejected
  reject_reason TEXT,
  created_at    TEXT NOT NULL,
  decided_at    TEXT
);

CREATE TABLE IF NOT EXISTS expenses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER,
  label       TEXT NOT NULL,           -- e.g. "PLN bill", "AC repair"
  amount      REAL NOT NULL,           -- IDR
  category    TEXT,                    -- optional grouping
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  role        TEXT NOT NULL,        -- owner | tenant
  subject_id  INTEGER NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`);

// --- safe migrations: add newer columns if an older database is missing them ---
function addColumn(table, def) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`); } catch { /* already exists */ }
}
addColumn("rooms", "live_power REAL");     // current Watts (raw from device)
addColumn("rooms", "live_current REAL");   // current Amps  (raw from device)
addColumn("rooms", "live_voltage REAL");   // current Volts (raw from device)
addColumn("rooms", "live_at TEXT");        // when the live reading was taken

// --- multi-owner platform ---
addColumn("rooms", "owner_id INTEGER");          // which owner this room belongs to
addColumn("rooms", "utility TEXT DEFAULT 'electricity'"); // electricity | water | gas | other
addColumn("rooms", "unit TEXT DEFAULT 'kWh'");           // display unit for this meter
addColumn("tenants", "rent_amount REAL");                 // monthly rent in IDR (null = not tracked)
addColumn("tenants", "rent_due_day INTEGER");             // day of month rent is due (1-28)
addColumn("owners", "is_super INTEGER DEFAULT 0"); // 1 = super-admin (master console)
addColumn("owners", "display_name TEXT");        // friendly name in the master console
addColumn("owners", "tuya_access_id TEXT");      // each owner has their own Tuya keys
addColumn("owners", "tuya_access_secret TEXT");
addColumn("owners", "tuya_region TEXT");
addColumn("owners", "tuya_custom_endpoint TEXT"); // used when tuya_region='custom' — exact API endpoint from the owner's own Tuya Cloud Project
addColumn("owners", "qris_image TEXT");          // base64 PNG of the owner's QRIS
addColumn("owners", "payment_note TEXT");        // owner's top-up instructions to tenants
addColumn("owners", "bank_name TEXT");           // e.g. BCA, Mandiri
addColumn("owners", "bank_account_number TEXT"); // account number for transfers
addColumn("owners", "bank_account_name TEXT");   // account holder name
addColumn("owners", "phone TEXT");                // owner WhatsApp/phone for tenant contact
addColumn("owners", "cost_per_kwh REAL");         // what the owner pays PLN, for profit calc
addColumn("owners", "grace_enabled INTEGER DEFAULT 1"); // night emergency reserve on/off
addColumn("owners", "grace_kwh REAL DEFAULT 2");        // emergency kWh allowed after 0 at night
addColumn("owners", "grace_start INTEGER DEFAULT 22");  // night window start hour (local)
addColumn("owners", "grace_end INTEGER DEFAULT 6");     // night window end hour (local)
addColumn("owners", "totp_secret TEXT");                // 2FA (authenticator) secret
addColumn("owners", "totp_enabled INTEGER DEFAULT 0");  // 1 = 2FA required at login
addColumn("tenants", "deposit REAL");             // security deposit held
addColumn("rooms", "device_online INTEGER");      // 1/0 last-known device reachability
addColumn("rooms", "device_seen_at TEXT");        // when the device last responded
addColumn("rooms", "locked INTEGER DEFAULT 0");   // 1 = cut off & tamper-locked (empty balance)
addColumn("rooms", "buttons_locked INTEGER DEFAULT 0"); // 1 = physical buttons currently child-locked
addColumn("rooms", "tamper_at TEXT");             // last time the breaker was found on/unlocked while it should be locked
addColumn("rooms", "emerg_used REAL DEFAULT 0");  // emergency kWh drawn this month
addColumn("rooms", "emerg_period TEXT");          // which month emerg_used counts for (YYYY-MM)
addColumn("rooms", "manual_off INTEGER DEFAULT 0"); // 1 = owner turned it off by hand; meter leaves it off
addColumn("owners", "grace_month_kwh REAL DEFAULT 10"); // monthly emergency capacity per room

// Backfill: hand any unassigned rooms to the first real owner, and move the old
// global Tuya keys onto that owner so the existing device keeps working.
(function migrateToMultiOwner() {
  const firstOwner = db
    .prepare("SELECT id, tuya_access_id FROM owners WHERE COALESCE(is_super,0)=0 ORDER BY id LIMIT 1")
    .get();
  if (!firstOwner) return;
  db.prepare("UPDATE rooms SET owner_id = ? WHERE owner_id IS NULL").run(firstOwner.id);
  if (!firstOwner.tuya_access_id) {
    const gid = db.prepare("SELECT value FROM settings WHERE key='tuya_access_id'").get()?.value;
    const gsec = db.prepare("SELECT value FROM settings WHERE key='tuya_access_secret'").get()?.value;
    const greg = db.prepare("SELECT value FROM settings WHERE key='tuya_region'").get()?.value;
    if (gid && gsec) {
      db.prepare("UPDATE owners SET tuya_access_id=?, tuya_access_secret=?, tuya_region=? WHERE id=?")
        .run(gid, gsec, greg || "us", firstOwner.id);
    }
  }
})();

export default db;
export const now = () => new Date().toISOString();

export function getSetting(key) {
  return db.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? null;
}
export function setSetting(key, value) {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}
