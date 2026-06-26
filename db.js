// db.js
// SQLite storage. One file, no server. Mirrors how the Mia backend stores data.
//
// On Railway: mount a volume and set DB_PATH=/data/power.db so data survives restarts.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const DB_PATH = process.env.DB_PATH || "./data/power.db";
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
