// server.js
// The API. Two audiences:
//   /api/owner/...   -> the landlord dashboard (full control)
//   /api/tenant/...  -> the customer view (their balance + status)

import "dotenv/config";
import express from "express";
import db, { now, getSetting, setSetting } from "./db.js";
import {
  hash,
  verify,
  createSession,
  requireRole,
  makeAccessCode,
} from "./auth.js";
import { sendCommand, getDeviceStatus, getDeviceInfo, isTuyaConfigured } from "./tuya.js";
import { startMeter } from "./meter.js";

const app = express();
app.use(express.json());

// serve the two web pages straight from the repo root — no separate folder needed
app.get("/", (_req, res) => res.sendFile("index.html", { root: "." }));

const requireOwner = requireRole("owner");
const requireTenant = requireRole("tenant");

// ---------- health ----------
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, tuyaConfigured: isTuyaConfigured(), time: now() });
});

// tenant app gets a clean URL: <your-url>/tenant
app.get("/tenant", (_req, res) => res.sendFile("tenant.html", { root: "." }));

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
      switch_code: r.switch_code,
      energy_code: r.energy_code,
      energy_divisor: r.energy_divisor,
      price_per_kwh: r.price_per_kwh,
      balance_kwh: Number(r.balance_kwh.toFixed(3)),
      status: r.status, // ok | low | out
      is_on: !!r.is_on,
      live_power: r.live_power,
      live_current: r.live_current,
      live_at: r.live_at,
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
  // If the Tuya device changed, forget the old meter reading so the new device
  // re-baselines cleanly (otherwise the next poll sees a huge fake "jump").
  if (req.body.tuya_device_id !== undefined && req.body.tuya_device_id !== room.tuya_device_id) {
    db.prepare("UPDATE rooms SET last_reading = NULL WHERE id = ?").run(room.id);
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
  const tenant = db
    .prepare("SELECT id FROM tenants WHERE room_id = ? AND status = 'active'")
    .get(room.id);

  // relative add so a meter tick happening right now can't erase this
  db.prepare("UPDATE rooms SET balance_kwh = balance_kwh + ? WHERE id = ?").run(kwh, room.id);
  const fresh = db.prepare("SELECT balance_kwh FROM rooms WHERE id = ?").get(room.id);
  const low = Number(process.env.LOW_BALANCE_KWH || 5);
  db.prepare("UPDATE rooms SET status = ? WHERE id = ?")
    .run(fresh.balance_kwh <= low ? "low" : "ok", room.id);

  db.prepare(
    "INSERT INTO transactions (room_id, tenant_id, type, idr_amount, kwh_amount, note, created_at) VALUES (?,?,?,?,?,?,?)"
  ).run(room.id, tenant?.id || null, "topup", idr, kwh, `Rp${idr} @ Rp${room.price_per_kwh}/kWh`, now());

  res.json({ ok: true, added_kwh: Number(kwh.toFixed(3)), balance_kwh: Number(fresh.balance_kwh.toFixed(3)) });
});

// Add electricity directly by kWh (no money), e.g. a gift or correction.
app.post("/api/owner/rooms/:id/add-electricity", requireOwner, (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const kwh = Number(req.body?.kwh);
  if (!kwh) return res.status(400).json({ error: "kwh required" });
  db.prepare("UPDATE rooms SET balance_kwh = balance_kwh + ? WHERE id = ?").run(kwh, room.id);
  const fresh = db.prepare("SELECT balance_kwh FROM rooms WHERE id = ?").get(room.id);
  const low = Number(process.env.LOW_BALANCE_KWH || 5);
  db.prepare("UPDATE rooms SET status = ? WHERE id = ?")
    .run(fresh.balance_kwh <= 0 ? "out" : fresh.balance_kwh <= low ? "low" : "ok", room.id);
  db.prepare(
    "INSERT INTO transactions (room_id, type, kwh_amount, note, created_at) VALUES (?,?,?,?,?)"
  ).run(room.id, "add", kwh, req.body?.note || "Manual add", now());
  res.json({ ok: true, balance_kwh: Number(fresh.balance_kwh.toFixed(3)) });
});

// Manual override: force the relay on/off (e.g. maintenance).
app.post("/api/owner/rooms/:id/switch", requireOwner, async (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const on = !!req.body?.on;
  db.prepare("UPDATE rooms SET is_on = ? WHERE id = ?").run(on ? 1 : 0, room.id);
  if (isTuyaConfigured() && room.tuya_device_id) {
    try {
      await sendCommand(room.tuya_device_id, room.switch_code, on);
    } catch (e) {
      return res.status(502).json({ error: "Tuya command failed: " + e.message });
    }
  }
  res.json({ ok: true, is_on: on });
});

// Check-out: tenant moves out. Cuts power, wipes the balance (leftover counts as
// host revenue), forgets the meter baseline, and frees the room for the next tenant.
app.post("/api/owner/rooms/:id/checkout", requireOwner, async (req, res) => {
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(req.params.id);
  if (!room) return res.status(404).json({ error: "Room not found" });

  const tenant = db
    .prepare("SELECT * FROM tenants WHERE room_id = ? AND status = 'active'")
    .get(room.id);
  const leftover = Math.max(0, room.balance_kwh);

  if (leftover > 0) {
    db.prepare(
      "INSERT INTO transactions (room_id, tenant_id, type, idr_amount, kwh_amount, note, created_at) VALUES (?,?,?,?,?,?,?)"
    ).run(room.id, tenant?.id || null, "burnt", leftover * room.price_per_kwh, leftover,
          "Leftover kWh at check-out", now());
  }

  // wipe and re-baseline for the next tenant
  db.prepare(
    "UPDATE rooms SET balance_kwh = 0, is_on = 0, status = 'out', last_reading = NULL WHERE id = ?"
  ).run(room.id);
  if (tenant) db.prepare("UPDATE tenants SET status = 'expired' WHERE id = ?").run(tenant.id);

  // physically cut the power (best effort — never blocks the check-out)
  if (isTuyaConfigured() && room.tuya_device_id) {
    try { await sendCommand(room.tuya_device_id, room.switch_code, false); }
    catch (e) { console.error("[checkout] switch off failed:", e.message); }
  }
  res.json({ ok: true, burnt_kwh: Number(leftover.toFixed(3)) });
});

/* ======================================================================
   TUYA CONNECTION (owner sets this up once from the app)
   ====================================================================== */

app.get("/api/owner/tuya", requireOwner, (_req, res) => {
  const id = getSetting("tuya_access_id") || process.env.TUYA_ACCESS_ID || "";
  res.json({
    configured: isTuyaConfigured(),
    region: getSetting("tuya_region") || process.env.TUYA_REGION || "us",
    access_id_hint: id ? id.slice(0, 6) + "…" : "",
  });
});

app.post("/api/owner/tuya", requireOwner, (req, res) => {
  const { access_id, access_secret, region } = req.body || {};
  if (access_id) setSetting("tuya_access_id", access_id.trim());
  // keep existing secret if the field was left blank (so they can edit region only)
  if (access_secret) setSetting("tuya_access_secret", access_secret.trim());
  if (region) setSetting("tuya_region", region.trim().toLowerCase());
  res.json({ ok: true, configured: isTuyaConfigured() });
});

// Test a device: validates the keys AND auto-detects which datapoints to use.
app.post("/api/owner/tuya/test", requireOwner, async (req, res) => {
  const device_id = (req.body?.device_id || "").trim();
  if (!device_id) return res.status(400).json({ ok: false, error: "Enter a device ID" });
  if (!isTuyaConfigured())
    return res.status(400).json({ ok: false, error: "Save your Tuya keys first" });

  try {
    let info = null;
    try { info = await getDeviceInfo(device_id); } catch { /* some plans block this; ignore */ }
    const status = await getDeviceStatus(device_id);

    const has = (re) => status.find((d) => re.test(d.code));
    const boolDp = status.find(
      (d) => typeof d.value === "boolean" && /^switch(_1)?$/.test(d.code)
    ) || status.find((d) => typeof d.value === "boolean" && /switch/i.test(d.code));
    const energyDp =
      has(/forward_energy_total|total_forward_energy|energy_forward|total_energy|energy_total/i) ||
      has(/add_ele|cur_kwh|total_kwh|forward_energy/i) ||
      has(/energy|_ele$|electric/i);

    res.json({
      ok: true,
      device: info ? { name: info.name, online: info.online } : null,
      datapoints: status,
      detected: {
        switch_code: boolDp?.code || "switch",
        energy_code: energyDp?.code || "forward_energy_total",
        energy_divisor: 100,
        has_power: !!has(/cur_power/),
        has_current: !!has(/cur_current/),
        has_voltage: !!has(/cur_voltage/),
      },
    });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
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
