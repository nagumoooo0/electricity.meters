// meter.js
// The brain of the system. Runs on a loop. For every room with a Tuya device it:
//   1. reads the cumulative energy from the device
//   2. works out how much was used since last time
//   3. subtracts that from the room's prepaid balance
//   4. if the balance hits zero  -> switches the relay OFF (electricity stops)
//      if the room is topped up   -> switches the relay back ON
//   5. enforces rental duration   -> expired tenants get switched off
//
// It is written to NEVER crash the server: every room is wrapped in try/catch,
// and if Tuya isn't configured yet it simply skips the device work so you can
// still build and test everything else.

import db, { now } from "./db.js";
import { getDeviceStatus, sendCommand, isTuyaConfigured, credsForOwner } from "./tuya.js";

const INTERVAL_MS = Number(process.env.METER_INTERVAL_MS || 60_000);
const LOW_BALANCE_KWH = Number(process.env.LOW_BALANCE_KWH || 5);

function readEnergyFromStatus(status, code) {
  const dp = status.find((d) => d.code === code);
  return dp ? Number(dp.value) : null;
}

function setRoomSwitch(room, on) {
  // best-effort relay control; failures are logged but don't stop the loop
  const creds = credsForOwner(room.owner_id);
  if (!isTuyaConfigured(creds) || !room.tuya_device_id) return;
  sendCommand(creds, room.tuya_device_id, room.switch_code, on).catch((e) =>
    console.error(`[meter] switch ${on ? "ON" : "OFF"} failed for ${room.name}:`, e.message)
  );
}

// When Tuya looks broadly unreachable we enter "degraded mode": we keep reading,
// but we DO NOT cut anyone's power (fail-safe). Turning power back ON is still allowed.
let degraded = false;

async function processRoom(room, degradedNow) {
  // ---- duration control: has the active tenant's rental ended? ----
  const tenant = db
    .prepare("SELECT * FROM tenants WHERE room_id = ? AND status = 'active'")
    .get(room.id);
  if (tenant && new Date(tenant.rental_end) < new Date()) {
    db.prepare("UPDATE tenants SET status = 'expired' WHERE id = ?").run(tenant.id);
    db.prepare("UPDATE rooms SET is_on = 0, status = 'out' WHERE id = ?").run(room.id);
    setRoomSwitch(room, false);
    console.log(`[meter] ${room.name}: tenant rental ended -> switched off`);
    return "ok";
  }

  const creds = credsForOwner(room.owner_id);
  if (!isTuyaConfigured(creds) || !room.tuya_device_id) return "skip"; // nothing to meter yet

  // ---- read the meter (record device reachability) ----
  let status;
  try {
    status = await getDeviceStatus(creds, room.tuya_device_id);
  } catch (e) {
    db.prepare("UPDATE rooms SET device_online = 0 WHERE id = ?").run(room.id);
    console.error(`[meter] read failed for ${room.name}:`, e.message);
    return "offline";
  }

  // live load for the host dashboard (units vary by device, stored raw)
  const live_power = readEnergyFromStatus(status, "cur_power");
  const live_current = readEnergyFromStatus(status, "cur_current");
  const live_voltage = readEnergyFromStatus(status, "cur_voltage");
  db.prepare(
    "UPDATE rooms SET live_power = ?, live_current = ?, live_voltage = ?, live_at = ? WHERE id = ?"
  ).run(live_power, live_current, live_voltage, now(), room.id);

  const raw = readEnergyFromStatus(status, room.energy_code);
  if (raw === null || Number.isNaN(raw)) {
    db.prepare("UPDATE rooms SET device_online = 0 WHERE id = ?").run(room.id);
    return "offline"; // wrong code or device offline
  }
  // device answered with a valid reading -> it's online
  db.prepare("UPDATE rooms SET device_online = 1, device_seen_at = ? WHERE id = ?").run(now(), room.id);

  let used = 0;
  if (room.last_reading !== null && room.last_reading !== undefined) {
    const delta = raw - room.last_reading;
    // guard against a meter reset/power-cycle (reading goes backwards)
    used = delta > 0 ? delta / room.energy_divisor : 0;
    // guard against a corrupted forward spike wrongly burning the balance
    const maxPerTick = Number(process.env.MAX_KWH_PER_TICK || 100);
    if (used > maxPerTick) {
      console.warn(`[meter] ${room.name}: implausible jump ${used.toFixed(1)} kWh ignored`);
      used = 0;
    }
  }

  // ---- race-safe balance update ----
  // There was a network read (await) above. A top-up could have landed in that
  // gap. So we DON'T write a stale "balance - used" (that would erase the top-up).
  // Instead we apply a RELATIVE decrement in SQL, which composes correctly with a
  // concurrent top-up doing "balance + amount". Then we re-read the fresh value.
  db.prepare(
    "UPDATE rooms SET balance_kwh = MAX(0, balance_kwh - ?), last_reading = ? WHERE id = ?"
  ).run(used, raw, room.id);

  const fresh = db.prepare("SELECT balance_kwh, is_on FROM rooms WHERE id = ?").get(room.id);
  const balance = fresh.balance_kwh;

  let status_label = "ok";
  if (balance <= 0) status_label = "out";
  else if (balance <= LOW_BALANCE_KWH) status_label = "low";
  db.prepare("UPDATE rooms SET status = ? WHERE id = ?").run(status_label, room.id);

  if (used > 0) {
    db.prepare(
      "INSERT INTO consumption_log (room_id, kwh_used, balance_kwh, created_at) VALUES (?,?,?,?)"
    ).run(room.id, used, balance, now());
  }

  // ---- relay control ----
  const shouldBeOn = balance > 0 && (!tenant || tenant.status === "active");
  if (shouldBeOn && !fresh.is_on) {
    db.prepare("UPDATE rooms SET is_on = 1 WHERE id = ?").run(room.id);
    setRoomSwitch(room, true);
    console.log(`[meter] ${room.name}: balance restored -> switched on`);
  } else if (!shouldBeOn && fresh.is_on) {
    if (degradedNow) {
      // Tuya looks broadly down — don't trust a lone "empty" reading enough to cut power.
      console.warn(`[meter] ${room.name}: would switch off, but Tuya looks degraded — holding power ON`);
    } else {
      db.prepare("UPDATE rooms SET is_on = 0 WHERE id = ?").run(room.id);
      setRoomSwitch(room, false);
      console.log(`[meter] ${room.name}: balance empty -> switched off`);
    }
  }
  return "ok";
}

async function tick() {
  const rooms = db.prepare("SELECT * FROM rooms").all();
  let attempted = 0, offline = 0;
  for (const room of rooms) {
    try {
      const r = await processRoom(room, degraded);
      if (r === "ok" || r === "offline") { attempted++; if (r === "offline") offline++; }
    } catch (e) {
      console.error(`[meter] error on ${room.name}:`, e.message);
    }
  }
  // Decide degraded mode for the NEXT tick: many devices failing = probable Tuya outage.
  const was = degraded;
  degraded = attempted >= 3 && offline / attempted > 0.5;
  if (degraded && !was) console.warn(`[meter] DEGRADED MODE ON — ${offline}/${attempted} devices unreachable; pausing power cut-offs`);
  if (!degraded && was) console.log(`[meter] degraded mode cleared — ${offline}/${attempted} unreachable`);
}

export function startMeter() {
  console.log(`[meter] started — checking every ${INTERVAL_MS / 1000}s (per-owner Tuya)`);
  tick(); // run once at startup
  setInterval(tick, INTERVAL_MS);
}
