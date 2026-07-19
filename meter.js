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

// Night emergency reserve: figure out the local hour (default WIB) so the
// "don't cut power in the middle of the night" window is correct for Indonesia.
const TZ = process.env.TZ_NAME || "Asia/Jakarta";
function localHour() {
  try {
    const h = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hour12: false }).format(new Date());
    return parseInt(h, 10) % 24;
  } catch { return new Date().getHours(); }
}
function localPeriod() {
  // current month in local (Indonesian) time, e.g. "2026-07"
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit" }).formatToParts(new Date());
    const y = p.find((x) => x.type === "year").value;
    const m = p.find((x) => x.type === "month").value;
    return `${y}-${m}`;
  } catch { return new Date().toISOString().slice(0, 7); }
}
function isNightWindow(start, end) {
  const h = localHour();
  return start <= end ? (h >= start && h < end) : (h >= start || h < end); // handles wrap past midnight
}
// How many kWh a room may go "negative" right now.
// It's the room's REMAINING monthly emergency capacity — and only during the
// night window (when the host can't confirm payments), only if enabled, and
// never for a room that's already been locked off for non-payment.
function graceReserve(owner, room, remainingMonth) {
  if (!owner || owner.grace_enabled === 0) return 0;
  if (room.locked) return 0;
  const start = owner.grace_start == null ? 22 : Number(owner.grace_start);
  const end = owner.grace_end == null ? 6 : Number(owner.grace_end);
  if (!isNightWindow(start, end)) return 0;
  return Math.max(0, remainingMonth);
}

function readEnergyFromStatus(status, code) {
  const dp = status.find((d) => d.code === code);
  return dp ? Number(dp.value) : null;
}
function readBoolFromStatus(status, code) {
  const dp = status.find((d) => d.code === code);
  if (!dp) return null;
  return dp.value === true || dp.value === 1 || dp.value === "true";
}

function setRoomSwitch(room, on) {
  // best-effort relay control; failures are logged but don't stop the loop
  const creds = credsForOwner(room.owner_id);
  if (!isTuyaConfigured(creds) || !room.tuya_device_id) return;
  sendCommand(creds, room.tuya_device_id, room.switch_code, on).catch((e) =>
    console.error(`[meter] switch ${on ? "ON" : "OFF"} failed for ${room.name}:`, e.message)
  );
}
function setChildLock(room, on) {
  // best-effort tamper lock: locks the breaker's physical buttons so a tenant
  // can't switch it back on by hand. Ignored gracefully if the device lacks it.
  // On success we record the state so the dashboard can show a 🔒 badge.
  const creds = credsForOwner(room.owner_id);
  if (!isTuyaConfigured(creds) || !room.tuya_device_id) return;
  sendCommand(creds, room.tuya_device_id, "child_lock", on)
    .then(() => db.prepare("UPDATE rooms SET buttons_locked = ? WHERE id = ?").run(on ? 1 : 0, room.id))
    .catch(() => {});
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

  // Night emergency reserve: at night the balance may dip a little below zero so a
  // tenant isn't plunged into darkness at 2am. The small negative is "debt" that the
  // next top-up repays automatically (top-ups add to the balance).
  const owner = db.prepare("SELECT grace_enabled, grace_month_kwh, grace_start, grace_end FROM owners WHERE id = ?").get(room.owner_id);

  // Monthly emergency capacity: each room gets up to N kWh of emergency power per
  // month (default 10). Topping up re-arms the emergency; the monthly cap is the
  // hard limit so nobody can coast on free night power every day.
  const period = localPeriod();
  if ((room.emerg_period || "") !== period) {
    db.prepare("UPDATE rooms SET emerg_used = 0, emerg_period = ? WHERE id = ?").run(period, room.id);
    room.emerg_used = 0; room.emerg_period = period;
  }
  const monthCap = owner && owner.grace_month_kwh != null ? Number(owner.grace_month_kwh) : 10;
  const remainingMonth = Math.max(0, monthCap - (room.emerg_used || 0));
  const reserve = graceReserve(owner, room, remainingMonth); // 0 by day; remaining capacity at night

  const prevBal = Number(room.balance_kwh) || 0;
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

  // ---- race-safe balance update, with a night floor ----
  // A top-up could have landed during the network read above, so we stay RELATIVE
  // to balance_kwh in SQL (composes with "balance + amount"). The floor is 0 by day
  // and -reserve at night. MAX( MIN(balance, floor), balance - used ):
  //   • fresh usage can't push below the floor
  //   • existing debt is never erased, credit is never gifted (the MIN term)
  const floor = -reserve;
  db.prepare(
    "UPDATE rooms SET balance_kwh = MAX(MIN(balance_kwh, ?), balance_kwh - ?), last_reading = ? WHERE id = ?"
  ).run(floor, used, raw, room.id);

  const fresh = db.prepare("SELECT balance_kwh, is_on FROM rooms WHERE id = ?").get(room.id);
  const balance = fresh.balance_kwh;

  // Any increase in "debt" (balance below zero) is emergency power — count it
  // against this month's capacity.
  const debtBefore = Math.max(0, -prevBal);
  const debtAfter = Math.max(0, -balance);
  const emergDrawn = debtAfter - debtBefore;
  if (emergDrawn > 0) {
    db.prepare("UPDATE rooms SET emerg_used = COALESCE(emerg_used,0) + ? WHERE id = ?").run(emergDrawn, room.id);
  }

  // Paid up again -> release the lock (and the physical button-lock).
  if (room.locked && balance > 0) {
    db.prepare("UPDATE rooms SET locked = 0 WHERE id = ?").run(room.id);
    room.locked = 0;
    setChildLock(room, false);
    console.log(`[meter] ${room.name}: topped up -> unlocked`);
  }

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
  // Cut only when past the reserve floor; at night the floor is below zero, so
  // power stays on into the emergency reserve instead of dying at midnight.
  // Buttons locked = the machine is off (owner's tamper/off switch). Also never
  // power a room that's empty-locked or whose tenant has left.
  const shouldBeOn = !room.manual_off && !room.buttons_locked && !room.locked && balance > -reserve && (!tenant || tenant.status === "active");

  // Read the breaker's ACTUAL state, not just Sera's belief — so a power-cycle
  // reset (which turns the relay back on and clears child_lock) is caught.
  const actualOn = readBoolFromStatus(status, room.switch_code);   // true/false/null
  const actualLock = readBoolFromStatus(status, "child_lock");     // true/false/null
  if (actualOn !== null && (fresh.is_on ? 1 : 0) !== (actualOn ? 1 : 0)) {
    db.prepare("UPDATE rooms SET is_on = ? WHERE id = ?").run(actualOn ? 1 : 0, room.id); // sync to reality
  }
  const isOn = actualOn !== null ? actualOn : !!fresh.is_on;

  if (shouldBeOn && !isOn) {
    db.prepare("UPDATE rooms SET is_on = 1 WHERE id = ?").run(room.id);
    setRoomSwitch(room, true);
    console.log(`[meter] ${room.name}: balance restored -> switched on`);
  } else if (!shouldBeOn) {
    if (degradedNow) {
      console.warn(`[meter] ${room.name}: Tuya looks degraded — holding power ON`);
    } else {
      // Why should it be off? A soft manual-off (owner tapped Turn off) just keeps
      // the relay off — no lock, no tamper. A hard reason (empty balance, or a lock)
      // engages the tamper-proof child-lock and watches for reset/tampering.
      const hardLock = room.locked || room.buttons_locked || balance <= 0;

      if (isOn) {
        db.prepare("UPDATE rooms SET is_on = 0 WHERE id = ?").run(room.id);
        setRoomSwitch(room, false);
        // Only a hard-locked room being switched on counts as tampering.
        if (room.locked || room.buttons_locked) {
          db.prepare("UPDATE rooms SET tamper_at = ? WHERE id = ?").run(now(), room.id);
          console.warn(`[meter] TAMPER: ${room.name} was switched ON while locked — forced back off`);
        } else {
          console.log(`[meter] ${room.name}: re-asserted OFF`);
        }
      }
      // Empty balance -> engage the tamper-proof lock. Manual-off never auto-locks.
      if (hardLock && !room.manual_off) {
        if (!room.locked && balance <= 0) {
          db.prepare("UPDATE rooms SET locked = 1 WHERE id = ?").run(room.id);
        }
        if (actualLock === false) {
          setChildLock(room, true);
          if (room.locked || room.buttons_locked) {
            db.prepare("UPDATE rooms SET tamper_at = ? WHERE id = ?").run(now(), room.id);
            console.warn(`[meter] ${room.name}: child-lock had been cleared — re-locked`);
          }
        }
      }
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
