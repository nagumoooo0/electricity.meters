// server.js
// The API. Two audiences:
//   /api/owner/...   -> the landlord dashboard (full control)
//   /api/tenant/...  -> the customer view (their balance + status)

import "dotenv/config";
import express from "express";
import db, { now } from "./db.js";
import {
  hash,
  verify,
  createSession,
  requireRole,
  makeAccessCode,
} from "./auth.js";
import { sendCommand, tuyaConfigured } from "./tuya.js";
import { startMeter } from "./meter.js";

const app = express();
app.use(express.json());

const requireOwner = requireRole("owner");
const requireTenant = requireRole("tenant");

// ---------- health ----------
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, tuyaConfigured, time: now() });
});

// ---------- one-time owner setup ----------
// Call this once to create the landlord login. After that it's locked.
app.post("/api/owner/setup", (req, res) => {
  const existing = db.prepare("SELECT COUNT(*) AS n FROM owners").get();
  if (existing.n > 0) return res.status(403).json({ error: "Owner already exists" });
  const { username, password } = req.body || {};
  if (!username || !password)
    return res.status(400).json({ error: "username and password required" });
  db.prepare(
    "INSERT INTO owners (username, pass_hash, created_at) VALUES (?,?,?)"
  ).run(username, hash(password), now());
  res.json({ ok: true });
});

// ---------- owner login ----------
app.post("/api/owner/login", (req, res) => {
  const { username, password } = req.body || {};
  const owner = db.prepare("SELECT * FROM owners WHERE username = ?").get(username);
  if (!owner || !verify(password, owner.pass_hash))
    return res.status(401).json({ error: "Wrong username or password" });
  res.json({ token: createSession("owner", owner.id), username });
});

// ---------- tenant login ----------
app.post("/api/tenant/login", (req, res) => {
  const { username, code } = req.body || {};
  const tenant = db.prepare("SELECT * FROM tenants WHERE username = ?").get(username);
  if (!tenant || !verify(code, tenant.access_hash))
    return res.status(401).json({ error: "Wrong username or code" });
  if (tenant.status !== "active")
    return res.status(403).json({ error: "This rental has ended" });
  res.json({ token: createSession("tenant", tenant.id), name: tenant.name });
});

/* ======================================================================
   OWNER ROUTES
   ====================================================================== */

// Dashboard: every room with its balance, status, and current tenant.
app.get("/api/owner/rooms", requireOwner, (_req, res) => {
  const rooms = db.prepare("SELECT * FROM rooms ORDER BY id").all();
  const data = rooms.map((r) => {
    const tenant = db
      .prepare("SELECT id, name, username, rental_start, rental_end, status FROM tenants WHERE room_id = ? AND status = 'active'")
      .get(r.id);
    return {
      id: r.id,
      name: r.name,
      tuya_device_id: r.tuya_device_id,
      price_per_kwh: r.price_per_kwh,
      balance_kwh: Number(r.balance_kwh.toFixed(3)),
      status: r.status, // ok | low | out
      is_on: !!r.is_on,
      tenant: tenant || null,
    };
  });
  res.json({ rooms: data });
});

// Create a room (and link a Tuya device).
app.post("/api/owner/rooms", requireOwner, (req, res) => {
  const {
    name,
    tuya_device_id = null,
    switch_code = "switch",
    energy_code = "forward_energy_total",
    energy_divisor = 100,
    price_per_kwh = 1500,
  } = req.body || {};
  if (!name) return res.status(400).json({ error: "name required" });
  const info = db
    .prepare(
      `INSERT INTO rooms (name, tuya_device_id, switch_code, energy_code, energy_divisor, price_per_kwh, created_at)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(name, tuya_device_id, switch_code, energy_code, energy_divisor, price_per_kwh, now());
  res.json({ ok: true, id: info.lastInsertRowid });
});

// Edit a room's settings.
app.patch("/api/owner/rooms/:id", requireOwner, (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const fields = ["name", "tuya_device_id", "switch_code", "energy_code", "energy_divisor", "price_per_kwh"];
  for (const f of fields) {
    if (req.body[f] !== undefined) {
      db.prepare(`UPDATE rooms SET ${f} = ? WHERE id = ?`).run(req.body[f], room.id);
    }
  }
  res.json({ ok: true });
});

app.delete("/api/owner/rooms/:id", requireOwner, (req, res) => {
  db.prepare("DELETE FROM tenants WHERE room_id = ?").run(req.params.id);
  db.prepare("DELETE FROM rooms WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

// Top up by money: owner records that the tenant paid X rupiah; we convert to kWh.
app.post("/api/owner/rooms/:id/topup", requireOwner, (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const idr = Number(req.body?.idr_amount);
  if (!idr || idr <= 0) return res.status(400).json({ error: "idr_amount required" });

  const kwh = idr / room.price_per_kwh;
  const newBalance = room.balance_kwh + kwh;
  const tenant = db
    .prepare("SELECT id FROM tenants WHERE room_id = ? AND status = 'active'")
    .get(room.id);

  db.prepare("UPDATE rooms SET balance_kwh = ?, status = 'ok' WHERE id = ?").run(newBalance, room.id);
  db.prepare(
    "INSERT INTO transactions (room_id, tenant_id, type, idr_amount, kwh_amount, note, created_at) VALUES (?,?,?,?,?,?,?)"
  ).run(room.id, tenant?.id || null, "topup", idr, kwh, `Rp${idr} @ Rp${room.price_per_kwh}/kWh`, now());

  res.json({ ok: true, added_kwh: Number(kwh.toFixed(3)), balance_kwh: Number(newBalance.toFixed(3)) });
});

// Add electricity directly by kWh (no money), e.g. a gift or correction.
app.post("/api/owner/rooms/:id/add-electricity", requireOwner, (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const kwh = Number(req.body?.kwh);
  if (!kwh) return res.status(400).json({ error: "kwh required" });
  const newBalance = room.balance_kwh + kwh;
  db.prepare("UPDATE rooms SET balance_kwh = ?, status = 'ok' WHERE id = ?").run(newBalance, room.id);
  db.prepare(
    "INSERT INTO transactions (room_id, type, kwh_amount, note, created_at) VALUES (?,?,?,?,?)"
  ).run(room.id, "add", kwh, req.body?.note || "Manual add", now());
  res.json({ ok: true, balance_kwh: Number(newBalance.toFixed(3)) });
});

// Manual override: force the relay on/off (e.g. maintenance).
app.post("/api/owner/rooms/:id/switch", requireOwner, async (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const on = !!req.body?.on;
  db.prepare("UPDATE rooms SET is_on = ? WHERE id = ?").run(on ? 1 : 0, room.id);
  if (tuyaConfigured && room.tuya_device_id) {
    try {
      await sendCommand(room.tuya_device_id, room.switch_code, on);
    } catch (e) {
      return res.status(502).json({ error: "Tuya command failed: " + e.message });
    }
  }
  res.json({ ok: true, is_on: on });
});

// ---- tenants ----
app.post("/api/owner/tenants", requireOwner, (req, res) => {
  const { room_id, name, months = 1 } = req.body || {};
  if (!room_id || !name) return res.status(400).json({ error: "room_id and name required" });
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(room_id);
  if (!room) return res.status(404).json({ error: "Room not found" });

  // generate a unique-ish username and an access code
  const username = (name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "tenant") + Math.floor(Math.random() * 900 + 100);
  const code = makeAccessCode();
  const start = new Date();
  const end = new Date();
  end.setMonth(end.getMonth() + Number(months));

  db.prepare(
    `INSERT INTO tenants (room_id, name, username, access_hash, rental_start, rental_end, created_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run(room_id, name, username, hash(code), start.toISOString(), end.toISOString(), now());

  // hand back the login ONCE so the owner can pass it to the tenant
  res.json({ ok: true, username, code, rental_end: end.toISOString() });
});

// Duration control: extend the active tenant by N months.
app.post("/api/owner/tenants/:id/extend", requireOwner, (req, res) => {
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(req.params.id);
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  const months = Number(req.body?.months || 1);
  // extend from whichever is later: today or current end date
  const base = new Date(Math.max(Date.now(), new Date(tenant.rental_end).getTime()));
  base.setMonth(base.getMonth() + months);
  db.prepare("UPDATE tenants SET rental_end = ?, status = 'active' WHERE id = ?").run(
    base.toISOString(),
    tenant.id
  );
  res.json({ ok: true, rental_end: base.toISOString() });
});

app.delete("/api/owner/tenants/:id", requireOwner, (req, res) => {
  db.prepare("DELETE FROM tenants WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

/* ======================================================================
   TENANT ROUTES (the customer app)
   ====================================================================== */

app.get("/api/tenant/me", requireTenant, (req, res) => {
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Not found" });
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(tenant.room_id);
  const recent = db
    .prepare("SELECT kwh_used, created_at FROM consumption_log WHERE room_id = ? ORDER BY id DESC LIMIT 20")
    .all(tenant.room_id);
  res.json({
    name: tenant.name,
    room: room.name,
    rental_end: tenant.rental_end,
    balance_kwh: Number(room.balance_kwh.toFixed(2)),
    status: room.status, // ok | low | out
    power_on: !!room.is_on,
    price_per_kwh: room.price_per_kwh,
    recent_usage: recent,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[server] GoElektrik Power API on port ${PORT}`);
  startMeter();
});
