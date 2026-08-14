// server.js
// The API. Two audiences:
//   /api/owner/...   -> the landlord dashboard (full control)
//   /api/tenant/...  -> the customer view (their balance + status)

import "dotenv/config";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import db, { now, getSetting, setSetting, DB_PATH } from "./db.js";
import {
  hash,
  verify,
  createSession,
  requireRole,
  makeAccessCode,
} from "./auth.js";
import { sendCommand, getDeviceStatus, getDeviceInfo, isTuyaConfigured, credsForOwner, listDevices, deviceKind } from "./tuya.js";
import { startMeter } from "./meter.js";
import { generateSecret, verifyTotp, otpauthURL } from "./totp.js";

const app = express();
app.set("trust proxy", 1); // Railway sits behind a proxy; needed for real client IPs
app.use(express.json({ limit: "6mb" })); // allow uploaded QRIS images

// Build marker so the master console can tell whether the latest server is live.
const SERA_BUILD = "2026-07-18-2fa-security";
app.get("/api/version", (_req, res) => res.json({ build: SERA_BUILD, features: ["2fa", "security"] }));

// ---- simple brute-force guard for the login endpoints ----
// In-memory (single instance). Too many failures from one IP+username in the
// window -> temporarily blocked. Cleared on a successful login.
const LOGIN_MAX = Number(process.env.LOGIN_MAX_TRIES || 8);
const LOGIN_WINDOW_MS = Number(process.env.LOGIN_WINDOW_MS || 15 * 60 * 1000);
const loginFails = new Map();
function loginKey(req, username) { return `${req.ip}|${(username || "").toLowerCase()}`; }
function loginBlocked(key) {
  const rec = loginFails.get(key);
  if (!rec) return false;
  if (Date.now() - rec.first > LOGIN_WINDOW_MS) { loginFails.delete(key); return false; }
  return rec.count >= LOGIN_MAX;
}
function noteLoginFail(key) {
  const rec = loginFails.get(key);
  if (!rec || Date.now() - rec.first > LOGIN_WINDOW_MS) loginFails.set(key, { count: 1, first: Date.now() });
  else rec.count++;
}
function clearLoginFails(key) { loginFails.delete(key); }
// occasional cleanup so the map can't grow unbounded
setInterval(() => {
  const cutoff = Date.now() - LOGIN_WINDOW_MS;
  for (const [k, v] of loginFails) if (v.first < cutoff) loginFails.delete(k);
}, 30 * 60 * 1000).unref?.();

// serve the two web pages straight from the repo root — no separate folder needed
app.get("/", (_req, res) => res.sendFile("index.html", { root: "." }));

const requireOwner = requireRole("owner");
const requireTenantSession = requireRole("tenant");
// A tenant may only reach their app while their rental is active. Once the host
// checks them out (status !== 'active'), every tenant endpoint returns 401 — which
// logs them out of the app. The room and all its history stay with the host.
const requireTenant = (req, res, next) => {
  requireTenantSession(req, res, () => {
    const t = db.prepare("SELECT status FROM tenants WHERE id = ?").get(req.subjectId);
    if (!t || t.status !== "active") return res.status(401).json({ error: "This rental has ended" });
    next();
  });
};
const requireSuper = requireRole("super");

// fetch a room ONLY if it belongs to this owner (data isolation)
const ownerRoom = (roomId, ownerId) =>
  db.prepare("SELECT * FROM rooms WHERE id = ? AND owner_id = ?").get(roomId, ownerId);

// --- usage intelligence: learn each room's habits from its real consumption ---
function roomUsage(roomId) {
  const d7 = new Date(Date.now() - 7 * 864e5).toISOString();
  const d1 = new Date(Date.now() - 1 * 864e5).toISOString();
  const sum7 = db.prepare("SELECT COALESCE(SUM(kwh_used),0) s FROM consumption_log WHERE room_id=? AND created_at>=?").get(roomId, d7).s;
  const sum1 = db.prepare("SELECT COALESCE(SUM(kwh_used),0) s FROM consumption_log WHERE room_id=? AND created_at>=?").get(roomId, d1).s;
  return { avgDaily: sum7 / 7, last24: sum1 };
}
function predictDaysLeft(balance, avgDaily) {
  if (!avgDaily || avgDaily <= 0) return null;     // not enough history yet
  return Math.max(0, balance / avgDaily);
}

// --- rent tracking: is this tenant paid up for the current month? ---
// Uses local (Indonesian) time so the billing month flips at local midnight,
// not 7 hours early on the server's UTC clock.
const APP_TZ = process.env.TZ_NAME || "Asia/Jakarta";
function currentPeriod(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: APP_TZ, year: "numeric", month: "2-digit" }).formatToParts(date);
    const y = parts.find((p) => p.type === "year").value;
    const m = parts.find((p) => p.type === "month").value;
    return `${y}-${m}`;
  } catch {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }
}
function rentStatus(tenant) {
  if (!tenant || !tenant.rent_amount) return null; // rent not set for this tenant
  const now = new Date();
  const period = currentPeriod(now);
  const paid = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM rent_payments WHERE tenant_id=? AND period=?")
    .get(tenant.id, period).s;
  const dueDay = Math.min(28, Math.max(1, tenant.rent_due_day || 1));
  const today = now.getDate();
  let state = "paid", overdue_days = 0;
  if (paid < tenant.rent_amount) {
    if (today >= dueDay) { state = "overdue"; overdue_days = today - dueDay; }
    else state = "due";
  }
  return { period, amount: tenant.rent_amount, paid, due_day: dueDay, state, overdue_days };
}

// master console (super-admin) page
app.get("/master", (_req, res) => res.sendFile("master.html", { root: "." }));

// ---------- health ----------
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: now() });
});

// tenant app gets a clean URL: <your-url>/tenant
app.get("/tenant", (_req, res) => res.sendFile("tenant.html", { root: "." }));

/* ---------- PWA: makes the site installable as a real app ---------- */
const ICON_192 = "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAACOUlEQVR42u3dsa2EMBBFUaAAUkQDrpKQKmmAMiAlQrIgsGfOKWH17qy10tcf56VcAyQ1+QgQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABAACAAGAAEAAIAAQAAgABIAAQAA04twOH4IAjB8BgABcfwRg/AjA+BEACMD1RwCBxy8MAbj8CAAE4PojAONHAMaPAEAArj8CMH4EYPwIAATg+iMA40cAxo8AQACuPwLoc/xiEoDLjwBAAK4/AjB+BGD8CAD+Ms5LuXwMrv+6F98AGL8AMH4BkEH28Qsg+fVHAJ4+AsD4BYB3vwCIff2NXwDGjwAyvvsRgHc/AvD0QQDGjwCMHwF48wuASNff+AWQ+ulDHX8RFig21983gHc/Ash2/Y1fAC4/AjB+BAACcP0RgPEjgBb8+QuQ8QvA5UcAxo8AjB8BgABcfwTQoi+/ABm/AFx+BGD8CMD4EQAIwPVHAD2o+QXI+AXg8iMA40cAxo8AjB8BgAB69PYLkOsvAE8fBGD8CMD4EYDxIwAQQATPX4BcfwF4+iAA46dF/kUSvgFAACAAEAAIAAQAAgABgABAACAAEAAIAAQAAgABgABAACAAEAAIAAQAAgABgABAACAAEAAIAAQAAgABgABAACAAEAAIAAQAAgABgABAACAAEAAIAAQAAgABgABAACAABAACgJxuuDuP4ol/rcwAAAAASUVORK5CYII=";
const ICON_512 = "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAAImUlEQVR42u3bsbHqMBRFUYkCnGpoQFUSUiUNUIZIHTEYbCzprlXB/07OvsxTXkptCQAI5eITAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAAAQAD4BAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAzOF5e/gIIAAA4w8IAABAAACuf0AAAMYfEACA8QcEAAAgAADXPyAAAOMPCADgzPEXByAAAAABAMx+/QMCADD+gAAAjD8gAAAAAQC4/gEBABh/QAAAxh8QAACAAABc/4AAAIw/IAAA4w8IAABAAACuf0AAgPEHEABg/AUFCAAAQAAArn9AAADGHxAAgPEHBAAAIAAA1z8gAADjDwgAwPgDAgAAEACA6x8QAIDxBwQAYPwBAQAACABw/QMIADD+AAIAjD+AAACECAgAnwCMLiAAAOMPCADA+AMCAAAQAIDrHxAAgPEHBABg/AEBAAAIAMD1DwgAwPgDAgCMP4AAAAAEALj+AQQAGH8AAQDGH0AAAAACAFz//v2AAADjCQgAwPgDAgAAEACA6x8QAIDxBwQAYPwBAQAACABw/QMIADD+AAIAjD+AAAAABAC4/gEEABh/AAEAxh9AAAAAAgBc//7PgAAAQwggAMD4AwIAABAAgOsfEACA8QcEABh/AAEAAAwlL6U2nwFc/xzjeq8+An4BAOOP8QcBAMYf4w8CAMD4gwAA1z+AAADjj+sfBAAYf4w/CAAA4w8CAFz/GH8QAGD8Mf4gAMD4AwLAJwBw/SMAwPUPxh8BAMYfjD8CAIw/xt9HQAAAGH8QAOD6BxAAYPxx/YMAAOOP8QcBAGD8QQCA6x/jDwIAjD/GHwQAGH8AAQDg+gcBAK5/jD8IADD+GH8QABh/44/xBwEAYPxBAOD6x/j7CAgAMP4AAgCMP65/EAAAxh8EALj+Mf4gAMD4Y/xBAIDxx/iDAAAABAC4/nH9gwAA44/xBwEAxh/jDwIAwPiDAADXP8YfBADGHwABgPEH1z8IAMD4AwIA1z/GH0gppZSXUpvPAALJ+INfAACMPwgAwPVv/EEAAAACAMD1DwIAwPiDAAAw/iAAAIw/CABgH1FeABh/EAAAgAAAXP+AAACMPyAAAOMPCADA+IMA8AlgbLO+ADD+IAAAAAEAzM71DwIAMP6AAACMPyAAAOMPCACIZpYXAMYfBAAAIACA2bn+QQAAxh8QAIDxBwQAYPwBAQDRjfoCwPiDAABc/oAAAAAEAOD6BwQAYPwBAQAYf0AAQCyjvAAw/iAAAJc/IAAAAAEAuP4BAQAYf0AAAMYfEAAQW68vAIw/CADA5Q8IAABAAACuf0AAAMYfEACA8QcEALDWywsA4w8CAHD5AwIAABAAgOsfEACA8QcEALDBmX8AaPxBAAAuf0AAAMYfEACA8QcEAAAgAADXPyAAgE/98wWA8QcBALj8AQEAGH9AAADGHxAAAIAAAFz/gAAAvnXkCwDjDwIAcPkDAgAw/oAAAIw/IAAAAAEAuP4BAQDsZc8XAMYfEADg8gcEAGD8AQEAGH9AAADGHxAAAIAAAI7yywsA1z8gACAY4w8IADD+AAIAjD+AAADjDwgAAEAAACfa8gLA9Q8IAAjG+AMCAIw/gAAA4w8gAMD4AwgAABAAQEfevQBw/QMCAIIx/oAAAOMPIADA+AMIADD+AAIAABAA0LH1CwDXPyAAIBjjDwgAMP4Au8tLqc1nAAC/AAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAQAACAAAAABAAAIAABAAAAAAgAAEAAAgAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAgAAEAAAAACAAAQAACAAAAABAAAIAAAAAEAAAIAABAAAIAAAAAEAAAgAAAAAQAACAAAoC8v+jBqcbauZQsAAAAASUVORK5CYII=";
app.get("/icon-192.png", (_q, res) => res.type("png").send(Buffer.from(ICON_192, "base64")));
app.get("/icon-512.png", (_q, res) => res.type("png").send(Buffer.from(ICON_512, "base64")));

const manifest = (name, short, start, theme, bg) => ({
  name, short_name: short, start_url: start, scope: "/", display: "standalone",
  background_color: bg, theme_color: theme, orientation: "portrait",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
});
app.get("/manifest-owner.webmanifest", (_q, res) =>
  res.type("application/manifest+json").send(JSON.stringify(
    manifest("Sera", "Sera", "/", "#0e1726", "#e9edf2"))));
app.get("/manifest-tenant.webmanifest", (_q, res) =>
  res.type("application/manifest+json").send(JSON.stringify(
    manifest("Listrik Saya \u2014 Sera", "Listrik Saya", "/tenant", "#0e1726", "#0e1726"))));

const SW = `const C='ge-v1';
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(C).then(x=>x.put(e.request,c)).catch(()=>{});return r;}).catch(()=>caches.match(e.request)));
});`;
app.get("/sw.js", (_q, res) => res.type("application/javascript").send(SW));


// ---------- one-time owner setup ----------
// Call this once to create the landlord login. After that it's locked.
app.post("/api/owner/setup", (_req, res) => {
  // Public self-signup is disabled. Owner accounts are created only by the
  // super-admin from the master console (POST /api/super/owners).
  return res.status(403).json({ error: "Self-signup is disabled. Ask the administrator to create your account." });
});

// ---------- owner login ----------
app.post("/api/owner/login", (req, res) => {
  const { username, password } = req.body || {};
  const key = loginKey(req, username);
  if (loginBlocked(key)) return res.status(429).json({ error: "Too many attempts. Please wait 15 minutes and try again." });
  const owner = db
    .prepare("SELECT * FROM owners WHERE username = ? AND COALESCE(is_super,0) = 0")
    .get(username);
  if (!owner || !verify(password, owner.pass_hash)) {
    noteLoginFail(key);
    return res.status(401).json({ error: "Wrong username or password" });
  }
  clearLoginFails(key);
  res.json({ token: createSession("owner", owner.id), username });
});

// ---------- tenant login ----------
app.post("/api/tenant/login", (req, res) => {
  const { username, code } = req.body || {};
  const key = loginKey(req, username);
  if (loginBlocked(key)) return res.status(429).json({ error: "Too many attempts. Please wait 15 minutes and try again." });
  const tenant = db.prepare("SELECT * FROM tenants WHERE username = ?").get(username);
  if (!tenant || !verify(code, tenant.access_hash)) {
    noteLoginFail(key);
    return res.status(401).json({ error: "Wrong username or code" });
  }
  if (tenant.status !== "active")
    return res.status(403).json({ error: "This rental has ended" });
  clearLoginFails(key);
  res.json({ token: createSession("tenant", tenant.id), name: tenant.name });
});

/* ======================================================================
   OWNER ROUTES
   ====================================================================== */

// Dashboard: every room with its balance, status, and current tenant.
app.get("/api/owner/rooms", requireOwner, (req, res) => {
  const rooms = db.prepare("SELECT * FROM rooms WHERE owner_id = ? ORDER BY id").all(req.subjectId);
  const own = db.prepare("SELECT grace_month_kwh FROM owners WHERE id = ?").get(req.subjectId);
  const monthCap = own && own.grace_month_kwh != null ? Number(own.grace_month_kwh) : 10;
  const data = rooms.map((r) => {
    const tenant = db
      .prepare("SELECT id, name, username, rental_start, rental_end, status, rent_amount, rent_due_day FROM tenants WHERE room_id = ? AND status = 'active'")
      .get(r.id);
    const usage = roomUsage(r.id);
    const dleft = predictDaysLeft(r.balance_kwh, usage.avgDaily);
    return {
      id: r.id,
      name: r.name,
      tuya_device_id: r.tuya_device_id,
      switch_code: r.switch_code,
      energy_code: r.energy_code,
      energy_divisor: r.energy_divisor,
      price_per_kwh: r.price_per_kwh,
      balance_kwh: Number(Math.max(0, r.balance_kwh).toFixed(3)),
      emergency: !!r.is_on && r.balance_kwh <= 0, // on despite empty = night reserve in use
      emergency_left: Number(Math.max(0, monthCap - (r.emerg_used || 0)).toFixed(1)),
      emergency_cap: monthCap,
      locked: !!r.locked, // cut off & tamper-locked for empty balance
      buttons_locked: !!r.buttons_locked, // physical buttons child-locked (manual or auto)
      tamper_at: r.tamper_at || null, // last time the breaker was found on/unlocked while locked
      status: r.status, // ok | low | out
      is_on: !!r.is_on,
      live_power: r.live_power,
      live_current: r.live_current,
      live_at: r.live_at,
      avg_daily_kwh: Number(usage.avgDaily.toFixed(2)),
      days_left: dleft === null ? null : Number(dleft.toFixed(1)),
      utility: r.utility || "electricity",
      unit: r.unit || "kWh",
      device_online: r.tuya_device_id ? (r.device_online === null || r.device_online === undefined ? 1 : r.device_online) : 1,
      tenant: tenant || null,
      rent: tenant ? rentStatus(tenant) : null,
    };
  });
  res.json({ rooms: data });
});

// Insights: a money + usage report and smart, proactive alerts for this owner.
app.get("/api/owner/insights", requireOwner, (req, res) => {
  const oid = req.subjectId;
  const d = new Date();
  const startMonth = new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
  const in7 = new Date(Date.now() + 7 * 864e5).toISOString();

  const revenue_month = db.prepare(
    `SELECT COALESCE(SUM(t.idr_amount),0) v FROM transactions t JOIN rooms r ON t.room_id=r.id
     WHERE r.owner_id=? AND t.type='topup' AND t.created_at>=?`).get(oid, startMonth).v;
  const kwh_delivered_month = db.prepare(
    `SELECT COALESCE(SUM(t.kwh_amount),0) v FROM transactions t JOIN rooms r ON t.room_id=r.id
     WHERE r.owner_id=? AND t.type IN ('topup','add') AND t.created_at>=?`).get(oid, startMonth).v;
  const kwh_used_month = db.prepare(
    `SELECT COALESCE(SUM(c.kwh_used),0) v FROM consumption_log c JOIN rooms r ON c.room_id=r.id
     WHERE r.owner_id=? AND c.created_at>=?`).get(oid, startMonth).v;
  const rent_collected_month = db.prepare(
    `SELECT COALESCE(SUM(amount),0) v FROM rent_payments WHERE owner_id=? AND period=?`)
    .get(oid, currentPeriod()).v;
  const expenses_month = db.prepare(
    `SELECT COALESCE(SUM(amount),0) v FROM expenses WHERE owner_id=? AND created_at>=?`).get(oid, startMonth).v;
  const cost_per_kwh = db.prepare("SELECT cost_per_kwh FROM owners WHERE id=?").get(oid)?.cost_per_kwh || 0;
  const electricity_cost = kwh_delivered_month * cost_per_kwh;
  const electricity_profit = revenue_month - electricity_cost;
  const net_profit = revenue_month + rent_collected_month - electricity_cost - expenses_month;

  const rooms = db.prepare("SELECT * FROM rooms WHERE owner_id=? ORDER BY id").all(oid);
  let occupied = 0, out = 0;
  const alerts = [];

  for (const r of rooms) {
    const tenant = db.prepare("SELECT id, name, rental_end, rent_amount, rent_due_day FROM tenants WHERE room_id=? AND status='active'").get(r.id);
    if (tenant) occupied++;
    if (r.status === "out") { out++; alerts.push({ level: "out", room: r.name, msg: `${r.name} is out of electricity` }); }
    else if (r.status === "low") alerts.push({ level: "low", room: r.name, msg: `${r.name} is running low` });

    // device offline (configured but not responding)
    if (r.tuya_device_id && r.device_online === 0) {
      const since = r.device_seen_at ? ` (last seen ${new Date(r.device_seen_at).toLocaleString()})` : "";
      alerts.push({ level: "offline", room: r.name, msg: `${r.name}'s device is offline${since} — check power or tampering` });
    }

    const usage = roomUsage(r.id);
    const dleft = predictDaysLeft(r.balance_kwh, usage.avgDaily);
    if (dleft !== null && r.balance_kwh > 0 && dleft <= 3)
      alerts.push({ level: "soon", room: r.name, msg: `${r.name} will run out in about ${dleft.toFixed(1)} day(s)` });

    // anomaly: today's use is far above this room's own 7-day habit
    if (usage.avgDaily > 0.5 && usage.last24 > usage.avgDaily * 2)
      alerts.push({ level: "spike", room: r.name, msg: `${r.name} used ${usage.last24.toFixed(1)} kWh in 24h — about ${(usage.last24 / usage.avgDaily).toFixed(1)}× its usual` });

    if (tenant && tenant.rental_end <= in7 && tenant.rental_end >= d.toISOString()) {
      const days = Math.max(0, Math.ceil((new Date(tenant.rental_end) - d) / 864e5));
      alerts.push({ level: "expire", room: r.name, msg: `${tenant.name}'s rental in ${r.name} ends in ${days} day(s)` });
    }

    // rent overdue
    const rent = tenant ? rentStatus(tenant) : null;
    if (rent && rent.state === "overdue")
      alerts.push({ level: "rent", room: r.name, msg: `${tenant.name} — rent overdue ${rent.overdue_days} day(s) (${r.name})` });
  }

  const order = { out: 0, offline: 1, rent: 2, soon: 3, low: 4, spike: 5, expire: 6 };
  alerts.sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9));

  res.json({
    summary: {
      revenue_month: Math.round(revenue_month),
      rent_collected_month: Math.round(rent_collected_month),
      expenses_month: Math.round(expenses_month),
      electricity_profit: Math.round(electricity_profit),
      net_profit: Math.round(net_profit),
      has_cost: cost_per_kwh > 0,
      kwh_delivered_month: Number(kwh_delivered_month.toFixed(1)),
      kwh_used_month: Number(kwh_used_month.toFixed(1)),
      rooms_total: rooms.length,
      rooms_occupied: occupied,
      rooms_out: out,
      rooms_vacant: rooms.length - occupied,
    },
    alerts,
  });
});

/* ---------- expenses (for net-profit tracking) ---------- */
app.get("/api/owner/expenses", requireOwner, (req, res) => {
  const rows = db.prepare("SELECT id, label, amount, category, created_at FROM expenses WHERE owner_id=? ORDER BY id DESC LIMIT 100").all(req.subjectId);
  const d = new Date();
  const startMonth = new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
  const month_total = db.prepare("SELECT COALESCE(SUM(amount),0) v FROM expenses WHERE owner_id=? AND created_at>=?").get(req.subjectId, startMonth).v;
  res.json({ expenses: rows, month_total: Math.round(month_total) });
});
app.post("/api/owner/expenses", requireOwner, (req, res) => {
  const { label, amount, category } = req.body || {};
  if (!label || !amount || Number(amount) <= 0) return res.status(400).json({ error: "Label and amount required" });
  db.prepare("INSERT INTO expenses (owner_id, label, amount, category, created_at) VALUES (?,?,?,?,?)")
    .run(req.subjectId, String(label).slice(0, 80), Number(amount), category || null, now());
  res.json({ ok: true });
});
app.delete("/api/owner/expenses/:id", requireOwner, (req, res) => {
  const row = db.prepare("SELECT id FROM expenses WHERE id=? AND owner_id=?").get(req.params.id, req.subjectId);
  if (!row) return res.status(404).json({ error: "Not found" });
  db.prepare("DELETE FROM expenses WHERE id=?").run(row.id);
  res.json({ ok: true });
});

/* ---------- data backup (owner downloads everything) ---------- */
app.get("/api/owner/backup", requireOwner, (req, res) => {
  const oid = req.subjectId;
  const rooms = db.prepare("SELECT id, name, utility, unit, balance_kwh, price_per_kwh, status FROM rooms WHERE owner_id=?").all(oid);
  const roomIds = rooms.map(r => r.id);
  const inList = roomIds.length ? `(${roomIds.map(() => "?").join(",")})` : "(NULL)";
  const tenants = roomIds.length ? db.prepare(`SELECT id, room_id, name, username, rental_start, rental_end, rent_amount, rent_due_day, deposit, status FROM tenants WHERE room_id IN ${inList}`).all(...roomIds) : [];
  const transactions = roomIds.length ? db.prepare(`SELECT room_id, tenant_id, type, idr_amount, kwh_amount, note, created_at FROM transactions WHERE room_id IN ${inList} ORDER BY id`).all(...roomIds) : [];
  const rent = db.prepare("SELECT tenant_id, room_id, period, amount, note, paid_at FROM rent_payments WHERE owner_id=? ORDER BY id").all(oid);
  const expenses = db.prepare("SELECT label, amount, category, created_at FROM expenses WHERE owner_id=? ORDER BY id").all(oid);
  res.json({ exported_at: now(), rooms, tenants, transactions, rent, expenses });
});

/* ---------- accounting CSV export ---------- */
app.get("/api/owner/export.csv", requireOwner, (req, res) => {
  const oid = req.subjectId;
  const rooms = db.prepare("SELECT id, name FROM rooms WHERE owner_id=?").all(oid);
  const roomName = Object.fromEntries(rooms.map((r) => [r.id, r.name]));
  const ids = rooms.map((r) => r.id);
  const inList = ids.length ? `(${ids.map(() => "?").join(",")})` : "(NULL)";
  const rows = [];
  const tx = ids.length ? db.prepare(`SELECT room_id, type, idr_amount, kwh_amount, note, created_at FROM transactions WHERE room_id IN ${inList}`).all(...ids) : [];
  for (const t of tx) rows.push([t.created_at, t.type || "topup", roomName[t.room_id] || "", t.note || "", t.idr_amount || 0, t.kwh_amount || ""]);
  const rent = db.prepare("SELECT room_id, period, amount, paid_at FROM rent_payments WHERE owner_id=?").all(oid);
  for (const r of rent) rows.push([r.paid_at, "rent", roomName[r.room_id] || "", "Rent " + r.period, r.amount || 0, ""]);
  const ex = db.prepare("SELECT label, amount, created_at FROM expenses WHERE owner_id=?").all(oid);
  for (const e of ex) rows.push([e.created_at, "expense", "", e.label || "", -(e.amount || 0), ""]);
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const header = ["Date", "Type", "Room", "Description", "Amount_IDR", "kWh"];
  const q = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const csv = [header, ...rows].map((r) => r.map(q).join(",")).join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sera-accounting-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send("\uFEFF" + csv); // BOM so Excel opens UTF-8 correctly
});

/* ---------- monthly invoices (rent + electricity summary per tenant) ---------- */
app.get("/api/owner/invoices", requireOwner, (req, res) => {
  const oid = req.subjectId;
  const period = String(req.query.period || currentPeriod()).slice(0, 7);
  const [y, m] = period.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1)).toISOString();
  const end = new Date(Date.UTC(y, m, 1)).toISOString();
  const owner = db.prepare("SELECT display_name, username FROM owners WHERE id=?").get(oid);
  const rooms = db.prepare("SELECT * FROM rooms WHERE owner_id=?").all(oid);
  const items = [];
  for (const r of rooms) {
    const tenant = db.prepare("SELECT * FROM tenants WHERE room_id=? AND status='active'").get(r.id);
    if (!tenant) continue;
    const kwh = db.prepare("SELECT COALESCE(SUM(kwh_used),0) v FROM consumption_log WHERE room_id=? AND created_at>=? AND created_at<?").get(r.id, start, end).v;
    const topups = db.prepare("SELECT COALESCE(SUM(idr_amount),0) v FROM transactions WHERE room_id=? AND type='topup' AND created_at>=? AND created_at<?").get(r.id, start, end).v;
    const rentPaid = db.prepare("SELECT COALESCE(SUM(amount),0) v FROM rent_payments WHERE tenant_id=? AND period=?").get(tenant.id, period).v;
    const rent = tenant.rent_amount || 0;
    items.push({
      tenant: tenant.name, room: r.name, unit: r.unit || "kWh",
      rent, rent_paid: rentPaid, rent_due: Math.max(0, rent - rentPaid),
      kwh_used: Number(kwh.toFixed(1)), topups: Math.round(topups),
    });
  }
  res.json({ period, owner_name: owner?.display_name || owner?.username || "", items });
});

app.post("/api/owner/rooms", requireOwner, (req, res) => {
  const {
    name,
    tuya_device_id = null,
    switch_code = "switch",
    energy_code = "forward_energy_total",
    energy_divisor = 100,
    price_per_kwh = 1500,
    utility = "electricity",
    unit = "kWh",
  } = req.body || {};
  if (!name) return res.status(400).json({ error: "name required" });
  const info = db
    .prepare(
      `INSERT INTO rooms (name, tuya_device_id, switch_code, energy_code, energy_divisor, price_per_kwh, utility, unit, owner_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    .run(name, tuya_device_id, switch_code, energy_code, energy_divisor, price_per_kwh, utility, unit, req.subjectId, now());
  res.json({ ok: true, id: info.lastInsertRowid });
});

// Edit a room's settings.
app.patch("/api/owner/rooms/:id", requireOwner, (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const fields = ["name", "tuya_device_id", "switch_code", "energy_code", "energy_divisor", "price_per_kwh", "utility", "unit"];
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
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  db.prepare("DELETE FROM tenants WHERE room_id = ?").run(room.id);
  db.prepare("DELETE FROM rooms WHERE id = ?").run(room.id);
  res.json({ ok: true });
});

// When a payment lands and the balance goes positive, immediately release an
// electricity-lock (auto lock from an empty balance) — power back on, buttons
// unlocked — instead of waiting up to a minute for the next meter tick. A manual
// tamper lock (locked=0 but buttons_locked=1) is left untouched: it's the owner's.
function releaseIfPaid(roomId) {
  const r = db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId);
  if (!r || !r.locked || r.balance_kwh <= 0) return;
  db.prepare("UPDATE rooms SET locked = 0, is_on = 1 WHERE id = ?").run(r.id);
  const creds = credsForOwner(r.owner_id);
  if (isTuyaConfigured(creds) && r.tuya_device_id) {
    sendCommand(creds, r.tuya_device_id, r.switch_code, true).catch(() => {});
    sendCommand(creds, r.tuya_device_id, "child_lock", false)
      .then(() => db.prepare("UPDATE rooms SET buttons_locked = 0 WHERE id = ?").run(r.id))
      .catch(() => {});
  }
}

// Top up by money: owner records that the tenant paid X rupiah; we convert to kWh.
app.post("/api/owner/rooms/:id/topup", requireOwner, (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const idr = Number(req.body?.idr_amount);
  if (!idr || idr <= 0) return res.status(400).json({ error: "idr_amount required" });
  if (!room.price_per_kwh || room.price_per_kwh <= 0)
    return res.status(400).json({ error: "Set a price per kWh for this room first (Room settings)." });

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

  releaseIfPaid(room.id);
  res.json({ ok: true, added_kwh: Number(kwh.toFixed(3)), balance_kwh: Number(fresh.balance_kwh.toFixed(3)) });
});

// Add electricity directly by kWh (no money), e.g. a gift or correction.
app.post("/api/owner/rooms/:id/add-electricity", requireOwner, (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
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
  releaseIfPaid(room.id);
  res.json({ ok: true, balance_kwh: Number(fresh.balance_kwh.toFixed(3)) });
});

// Manual override: force the relay on/off (e.g. maintenance).
app.post("/api/owner/rooms/:id/switch", requireOwner, async (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const on = !!req.body?.on;
  // Remember an owner's manual OFF so the meter loop doesn't switch it back on.
  // Turning it on by hand clears the override and resumes normal automatic control.
  db.prepare("UPDATE rooms SET is_on = ?, manual_off = ? WHERE id = ?").run(on ? 1 : 0, on ? 0 : 1, room.id);
  const creds = credsForOwner(req.subjectId);
  if (isTuyaConfigured(creds) && room.tuya_device_id) {
    try {
      await sendCommand(creds, room.tuya_device_id, room.switch_code, on);
    } catch (e) {
      return res.status(502).json({ error: "Tuya command failed: " + e.message });
    }
  }
  res.json({ ok: true, is_on: on });
});

// Check-out: tenant moves out. Cuts power, wipes the balance (leftover counts as
// host revenue), forgets the meter baseline, and frees the room for the next tenant.
app.post("/api/owner/rooms/:id/checkout", requireOwner, async (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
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
  const creds = credsForOwner(req.subjectId);
  if (isTuyaConfigured(creds) && room.tuya_device_id) {
    try { await sendCommand(creds, room.tuya_device_id, room.switch_code, false); }
    catch (e) { console.error("[checkout] switch off failed:", e.message); }
  }

  // deposit refund helper: deposit minus any unpaid rent for the current month
  let deposit = null, unpaid_rent = 0, suggested_refund = null;
  if (tenant && tenant.deposit) {
    deposit = tenant.deposit;
    const rs = rentStatus(tenant);
    if (rs && rs.state !== "paid") unpaid_rent = Math.max(0, rs.amount - rs.paid);
    suggested_refund = Math.max(0, deposit - unpaid_rent);
  }
  res.json({ ok: true, burnt_kwh: Number(leftover.toFixed(3)), deposit, unpaid_rent, suggested_refund });
});

/* ======================================================================
   TUYA CONNECTION (owner sets this up once from the app)
   ====================================================================== */

app.get("/api/owner/tuya", requireOwner, (req, res) => {
  const o = db.prepare("SELECT tuya_access_id, tuya_region, tuya_custom_endpoint FROM owners WHERE id = ?").get(req.subjectId);
  const id = o?.tuya_access_id || "";
  res.json({
    configured: !!(o && o.tuya_access_id),
    region: o?.tuya_region || "us",
    custom_endpoint: o?.tuya_custom_endpoint || "",
    access_id_hint: id ? id.slice(0, 6) + "…" : "",
  });
});

app.post("/api/owner/tuya", requireOwner, (req, res) => {
  const { access_id, access_secret, region, custom_endpoint } = req.body || {};
  if (access_id) db.prepare("UPDATE owners SET tuya_access_id = ? WHERE id = ?").run(access_id.trim(), req.subjectId);
  if (access_secret) db.prepare("UPDATE owners SET tuya_access_secret = ? WHERE id = ?").run(access_secret.trim(), req.subjectId);
  if (region) db.prepare("UPDATE owners SET tuya_region = ? WHERE id = ?").run(region.trim().toLowerCase(), req.subjectId);
  if (region === "custom") {
    const ep = (custom_endpoint || "").trim().replace(/\/+$/, "");
    if (ep && !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i.test(ep))
      return res.status(400).json({ error: "That doesn't look like a valid https:// endpoint (e.g. https://openapi-xxx.tuya....com)" });
    db.prepare("UPDATE owners SET tuya_custom_endpoint = ? WHERE id = ?").run(ep || null, req.subjectId);
  }
  const creds = credsForOwner(req.subjectId);
  res.json({ ok: true, configured: isTuyaConfigured(creds) });
});

// Read-only: dump every DP (code + current value) a device reports, so we can
// see whether it exposes over-voltage threshold / breaker-trip controls and under
// what codes. Purely diagnostic — sends no commands, changes nothing.
app.get("/api/owner/rooms/:id/dps", requireOwner, async (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  if (!room.tuya_device_id) return res.status(400).json({ error: "No device attached to this room" });
  const creds = credsForOwner(req.subjectId);
  try {
    const status = await getDeviceStatus(creds, room.tuya_device_id);
    const dps = Array.isArray(status) ? status : (status?.result || []);
    res.json({ ok: true, device: room.tuya_device_id, dps });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Test a device: validates the keys AND auto-detects which datapoints to use.
app.post("/api/owner/tuya/test", requireOwner, async (req, res) => {
  const device_id = (req.body?.device_id || "").trim();
  if (!device_id) return res.status(400).json({ ok: false, error: "Enter a device ID" });
  const creds = credsForOwner(req.subjectId);
  if (!isTuyaConfigured(creds))
    return res.status(400).json({ ok: false, error: "Save your Tuya keys first" });

  try {
    let info = null;
    try { info = await getDeviceInfo(creds, device_id); } catch { /* some plans block this; ignore */ }
    const status = await getDeviceStatus(creds, device_id);

    const has = (re) => status.find((d) => re.test(d.code));
    const boolDp = status.find(
      (d) => typeof d.value === "boolean" && /^switch(_1)?$/.test(d.code)
    ) || status.find((d) => typeof d.value === "boolean" && /switch/i.test(d.code));
    const energyDp =
      has(/forward_energy_total|total_forward_energy|energy_forward|total_energy|energy_total/i) ||
      has(/water_total|total_water|flow_total|total_flow|volume_total|total_volume|cubic_meter/i) ||
      has(/add_ele|cur_kwh|total_kwh|forward_energy|add_flow|cur_flow/i) ||
      has(/energy|_ele$|electric|flow|water|volume|gas/i);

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

// Auto-discover all devices on this owner's Tuya account (no typing device IDs).
app.get("/api/owner/tuya/devices", requireOwner, async (req, res) => {
  const creds = credsForOwner(req.subjectId);
  if (!isTuyaConfigured(creds)) return res.status(400).json({ ok: false, error: "Connect your Tuya keys first" });
  // which device IDs are already attached to this owner's rooms (and to which room)?
  const usedRows = db.prepare("SELECT tuya_device_id, name FROM rooms WHERE owner_id=? AND tuya_device_id IS NOT NULL").all(req.subjectId);
  const usedMap = new Map(usedRows.map((r) => [r.tuya_device_id, r.name]));
  try {
    const devices = await listDevices(creds);
    const data = devices.map((d) => ({
      id: d.id,
      name: d.name || d.id,
      online: !!d.online,
      category: d.category || "",
      kind: deviceKind(d.category),
      product: d.product_name || "",
      attached: usedMap.has(d.id),
      room: usedMap.get(d.id) || null,
    }));
    res.json({ ok: true, devices: data });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Acknowledge / clear a room's tamper flag.
app.post("/api/owner/rooms/:id/clear-tamper", requireOwner, (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  db.prepare("UPDATE rooms SET tamper_at = NULL WHERE id = ?").run(room.id);
  res.json({ ok: true });
});

// Lock the physical buttons on a room's breaker (child lock), if the device supports it.
app.post("/api/owner/rooms/:id/childlock", requireOwner, async (req, res) => {
  const room = ownerRoom(req.params.id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  if (!room.tuya_device_id) return res.status(400).json({ error: "No device attached to this room" });
  const on = !!req.body?.on;
  const creds = credsForOwner(req.subjectId);
  // Locking the buttons means the machine is OFF — that's how the breaker behaves.
  // So on lock we also cut the relay; on unlock we let power resume if there's balance.
  let warning;
  if (on) {
    db.prepare("UPDATE rooms SET buttons_locked = 1, is_on = 0 WHERE id = ?").run(room.id);
    try { await sendCommand(creds, room.tuya_device_id, room.switch_code, false); } catch {}
    try { await sendCommand(creds, room.tuya_device_id, "child_lock", true); }
    catch { warning = "Saved, but this device may not support a hardware button lock."; }
  } else {
    db.prepare("UPDATE rooms SET buttons_locked = 0 WHERE id = ?").run(room.id);
    try { await sendCommand(creds, room.tuya_device_id, "child_lock", false); }
    catch { warning = "Saved, but this device may not support a hardware button lock."; }
    // resume power if there's balance and it isn't auto-locked for non-payment
    const fresh = db.prepare("SELECT balance_kwh, locked FROM rooms WHERE id = ?").get(room.id);
    if (!fresh.locked && fresh.balance_kwh > 0) {
      db.prepare("UPDATE rooms SET is_on = 1 WHERE id = ?").run(room.id);
      try { await sendCommand(creds, room.tuya_device_id, room.switch_code, true); } catch {}
    }
  }
  res.json({ ok: true, child_lock: on, warning });
});

/* ---------- per-owner payment (QRIS) ---------- */
app.get("/api/owner/payment", requireOwner, (req, res) => {
  const o = db.prepare("SELECT qris_image, payment_note, bank_name, bank_account_number, bank_account_name, phone, cost_per_kwh, grace_enabled, grace_month_kwh, grace_start, grace_end FROM owners WHERE id = ?").get(req.subjectId);
  res.json({
    qris: o?.qris_image || null,
    payment_note: o?.payment_note || "",
    bank_name: o?.bank_name || "",
    bank_account_number: o?.bank_account_number || "",
    bank_account_name: o?.bank_account_name || "",
    phone: o?.phone || "",
    cost_per_kwh: o?.cost_per_kwh || "",
    grace_enabled: o?.grace_enabled == null ? 1 : o.grace_enabled,
    grace_month_kwh: o?.grace_month_kwh == null ? 10 : o.grace_month_kwh,
    grace_start: o?.grace_start == null ? 22 : o.grace_start,
    grace_end: o?.grace_end == null ? 6 : o.grace_end,
  });
});
app.post("/api/owner/payment", requireOwner, (req, res) => {
  const { qris, payment_note, bank_name, bank_account_number, bank_account_name, phone, cost_per_kwh } = req.body || {};
  if (qris !== undefined) db.prepare("UPDATE owners SET qris_image = ? WHERE id = ?").run(qris || null, req.subjectId);
  if (payment_note !== undefined) db.prepare("UPDATE owners SET payment_note = ? WHERE id = ?").run(payment_note || "", req.subjectId);
  if (bank_name !== undefined) db.prepare("UPDATE owners SET bank_name = ? WHERE id = ?").run(bank_name || null, req.subjectId);
  if (bank_account_number !== undefined) db.prepare("UPDATE owners SET bank_account_number = ? WHERE id = ?").run(bank_account_number || null, req.subjectId);
  if (bank_account_name !== undefined) db.prepare("UPDATE owners SET bank_account_name = ? WHERE id = ?").run(bank_account_name || null, req.subjectId);
  if (phone !== undefined) db.prepare("UPDATE owners SET phone = ? WHERE id = ?").run(phone || null, req.subjectId);
  if (cost_per_kwh !== undefined) db.prepare("UPDATE owners SET cost_per_kwh = ? WHERE id = ?").run(cost_per_kwh ? Number(cost_per_kwh) : null, req.subjectId);
  const g = req.body || {};
  if (g.grace_enabled !== undefined) db.prepare("UPDATE owners SET grace_enabled = ? WHERE id = ?").run(g.grace_enabled ? 1 : 0, req.subjectId);
  if (g.grace_month_kwh !== undefined) db.prepare("UPDATE owners SET grace_month_kwh = ? WHERE id = ?").run(g.grace_month_kwh === "" ? 10 : Number(g.grace_month_kwh), req.subjectId);
  if (g.grace_start !== undefined) db.prepare("UPDATE owners SET grace_start = ? WHERE id = ?").run(g.grace_start === "" ? 22 : Number(g.grace_start), req.subjectId);
  if (g.grace_end !== undefined) db.prepare("UPDATE owners SET grace_end = ? WHERE id = ?").run(g.grace_end === "" ? 6 : Number(g.grace_end), req.subjectId);
  res.json({ ok: true });
});

// Tenant's own statement: their top-ups and rent payments.
app.get("/api/tenant/statement", requireTenant, (req, res) => {
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Not found" });
  const room = db.prepare("SELECT unit FROM rooms WHERE id = ?").get(tenant.room_id);
  const topups = db.prepare(
    "SELECT idr_amount, kwh_amount, type, created_at FROM transactions WHERE room_id=? AND created_at>=? ORDER BY id DESC LIMIT 30"
  ).all(tenant.room_id, tenant.rental_start);
  const rent = db.prepare(
    "SELECT period, amount, paid_at FROM rent_payments WHERE tenant_id=? ORDER BY paid_at DESC LIMIT 24"
  ).all(tenant.id);
  res.json({ unit: room?.unit || "kWh", topups, rent });
});

// ---- tenants ----
app.post("/api/owner/tenants", requireOwner, (req, res) => {
  const { room_id, name, months = 1, rent_amount = null, rent_due_day = null, deposit = null } = req.body || {};
  if (!room_id || !name) return res.status(400).json({ error: "room_id and name required" });
  const room = ownerRoom(room_id, req.subjectId);
  if (!room) return res.status(404).json({ error: "Room not found" });

  // generate a unique-ish username and an access code
  const username = (name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "tenant") + Math.floor(Math.random() * 900 + 100);
  const code = makeAccessCode();
  const start = new Date();
  const end = new Date();
  end.setMonth(end.getMonth() + Number(months));

  db.prepare(
    `INSERT INTO tenants (room_id, name, username, access_hash, rental_start, rental_end, rent_amount, rent_due_day, deposit, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(
    room_id, name, username, hash(code), start.toISOString(), end.toISOString(),
    rent_amount ? Number(rent_amount) : null,
    rent_due_day ? Number(rent_due_day) : null,
    deposit ? Number(deposit) : null,
    now()
  );

  // A fresh tenant resumes normal automatic control (clear any leftover manual-off).
  db.prepare("UPDATE rooms SET manual_off = 0 WHERE id = ?").run(room.id);

  // hand back the login ONCE so the owner can pass it to the tenant
  res.json({ ok: true, username, code, rental_end: end.toISOString() });
});

/* ---------- rent ---------- */
function tenantOfOwner(tenantId, ownerId) {
  return db.prepare("SELECT t.* FROM tenants t JOIN rooms r ON t.room_id=r.id WHERE t.id=? AND r.owner_id=?")
    .get(tenantId, ownerId);
}
// Set/update a tenant's monthly rent terms.
app.patch("/api/owner/tenants/:id/rent", requireOwner, (req, res) => {
  const tenant = tenantOfOwner(req.params.id, req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  const { rent_amount, rent_due_day, deposit } = req.body || {};
  if (rent_amount !== undefined)
    db.prepare("UPDATE tenants SET rent_amount=? WHERE id=?").run(rent_amount ? Number(rent_amount) : null, tenant.id);
  if (rent_due_day !== undefined)
    db.prepare("UPDATE tenants SET rent_due_day=? WHERE id=?").run(rent_due_day ? Number(rent_due_day) : null, tenant.id);
  if (deposit !== undefined)
    db.prepare("UPDATE tenants SET deposit=? WHERE id=?").run(deposit ? Number(deposit) : null, tenant.id);
  res.json({ ok: true });
});
// Record a rent payment.
app.post("/api/owner/tenants/:id/rent", requireOwner, (req, res) => {
  const tenant = tenantOfOwner(req.params.id, req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  const amount = Number(req.body?.amount);
  if (!amount || amount <= 0) return res.status(400).json({ error: "Enter the amount paid" });
  const period = (req.body?.period || currentPeriod()).slice(0, 7);
  db.prepare("INSERT INTO rent_payments (tenant_id, room_id, owner_id, period, amount, note, paid_at) VALUES (?,?,?,?,?,?,?)")
    .run(tenant.id, tenant.room_id, req.subjectId, period, amount, req.body?.note || null, now());
  res.json({ ok: true, status: rentStatus({ ...tenant, rent_amount: tenant.rent_amount }) });
});
// Rent status + payment history for a tenant.
app.get("/api/owner/tenants/:id/rent", requireOwner, (req, res) => {
  const tenant = tenantOfOwner(req.params.id, req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  const payments = db.prepare("SELECT period, amount, note, paid_at FROM rent_payments WHERE tenant_id=? ORDER BY paid_at DESC LIMIT 24").all(tenant.id);
  res.json({
    name: tenant.name,
    rent_amount: tenant.rent_amount || null,
    rent_due_day: tenant.rent_due_day || 1,
    deposit: tenant.deposit || null,
    status: rentStatus(tenant),
    payments,
  });
});

// Duration control: extend the active tenant by N months.
app.post("/api/owner/tenants/:id/extend", requireOwner, (req, res) => {
  const tenant = db
    .prepare("SELECT t.* FROM tenants t JOIN rooms r ON t.room_id = r.id WHERE t.id = ? AND r.owner_id = ?")
    .get(req.params.id, req.subjectId);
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
  const tenant = db
    .prepare("SELECT t.id FROM tenants t JOIN rooms r ON t.room_id = r.id WHERE t.id = ? AND r.owner_id = ?")
    .get(req.params.id, req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  db.prepare("DELETE FROM tenants WHERE id = ?").run(tenant.id);
  res.json({ ok: true });
});

// Resend login: make a fresh access code and return the tenant's login details.
app.post("/api/owner/tenants/:id/reset-code", requireOwner, (req, res) => {
  const tenant = db
    .prepare("SELECT t.* FROM tenants t JOIN rooms r ON t.room_id = r.id WHERE t.id = ? AND r.owner_id = ?")
    .get(req.params.id, req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Tenant not found" });
  const code = makeAccessCode();
  db.prepare("UPDATE tenants SET access_hash = ? WHERE id = ?").run(hash(code), tenant.id);
  res.json({ ok: true, username: tenant.username, code, name: tenant.name });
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
  const owner = db.prepare("SELECT phone, display_name, username FROM owners WHERE id = ?").get(room.owner_id);
  const usage = roomUsage(room.id);
  const dleft = predictDaysLeft(room.balance_kwh, usage.avgDaily);
  const emergency = !!room.is_on && room.balance_kwh <= 0; // power on despite empty = night reserve
  res.json({
    name: tenant.name,
    room: room.name,
    rental_end: tenant.rental_end,
    balance_kwh: Number(Math.max(0, room.balance_kwh).toFixed(2)), // never show a scary negative
    emergency,
    status: room.status, // ok | low | out
    power_on: !!room.is_on,
    price_per_kwh: room.price_per_kwh,
    utility: room.utility || "electricity",
    unit: room.unit || "kWh",
    days_left: dleft === null ? null : Number(dleft.toFixed(1)),
    owner_phone: owner?.phone || "",
    owner_name: owner?.display_name || owner?.username || "",
    recent_usage: recent,
  });
});

// What the tenant sees when they tap "Top Up": their owner's QRIS + instructions.
app.get("/api/tenant/payment", requireTenant, (req, res) => {
  const tenant = db.prepare("SELECT room_id FROM tenants WHERE id = ?").get(req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Not found" });
  const room = db.prepare("SELECT owner_id, price_per_kwh FROM rooms WHERE id = ?").get(tenant.room_id);
  const owner = room ? db.prepare("SELECT qris_image, payment_note, display_name, username, bank_name, bank_account_number, bank_account_name FROM owners WHERE id = ?").get(room.owner_id) : null;
  res.json({
    qris: owner?.qris_image || null,
    payment_note: owner?.payment_note || "",
    owner_name: owner?.display_name || owner?.username || "",
    price_per_kwh: room?.price_per_kwh || null,
    bank_name: owner?.bank_name || "",
    bank_account_number: owner?.bank_account_number || "",
    bank_account_name: owner?.bank_account_name || "",
  });
});

/* ---------- payment proof (tenant uploads → owner approves) ---------- */
// Tenant uploads proof of a payment they made (electricity top-up).
app.post("/api/tenant/payment-requests", requireTenant, (req, res) => {
  const tenant = db.prepare("SELECT * FROM tenants WHERE id = ?").get(req.subjectId);
  if (!tenant) return res.status(404).json({ error: "Not found" });
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(tenant.room_id);
  if (!room) return res.status(404).json({ error: "Room not found" });
  const amount = Number(req.body?.amount);
  if (!amount || amount <= 0) return res.status(400).json({ error: "Enter the amount you paid" });
  const kind = req.body?.kind === "rent" ? "rent" : "electricity";
  const pending = db.prepare("SELECT COUNT(*) n FROM payment_requests WHERE tenant_id=? AND status='pending'").get(tenant.id).n;
  if (pending >= 5) return res.status(429).json({ error: "You already have payments waiting for review." });
  db.prepare(
    `INSERT INTO payment_requests (owner_id, room_id, tenant_id, kind, amount, proof_image, note, status, created_at)
     VALUES (?,?,?,?,?,?,?, 'pending', ?)`
  ).run(room.owner_id, room.id, tenant.id, kind, amount, req.body?.proof || null, req.body?.note || null, now());
  res.json({ ok: true });
});

// Tenant sees the status of their own submissions.
app.get("/api/tenant/payment-requests", requireTenant, (req, res) => {
  const rows = db.prepare(
    "SELECT id, kind, amount, status, reject_reason, created_at, decided_at FROM payment_requests WHERE tenant_id=? ORDER BY id DESC LIMIT 8"
  ).all(req.subjectId);
  res.json({ requests: rows });
});

// Owner: count of pending proofs (for the dashboard badge).
app.get("/api/owner/payment-requests/count", requireOwner, (req, res) => {
  const n = db.prepare("SELECT COUNT(*) n FROM payment_requests WHERE owner_id=? AND status='pending'").get(req.subjectId).n;
  res.json({ pending: n });
});

// Owner: list proofs — pending (with image) first, then recent decided (without image).
app.get("/api/owner/payment-requests", requireOwner, (req, res) => {
  const rows = db.prepare(`
    SELECT pr.*, t.name AS tenant_name, r.name AS room_name, r.unit AS unit, r.price_per_kwh AS price_per_kwh
    FROM payment_requests pr
    JOIN rooms r ON pr.room_id = r.id
    LEFT JOIN tenants t ON pr.tenant_id = t.id
    WHERE pr.owner_id = ?
    ORDER BY CASE pr.status WHEN 'pending' THEN 0 ELSE 1 END, pr.id DESC
    LIMIT 30`).all(req.subjectId);
  const data = rows.map((x) => ({
    id: x.id, kind: x.kind, amount: x.amount, period: x.period,
    status: x.status, note: x.note, reject_reason: x.reject_reason,
    proof: x.status === "pending" ? (x.proof_image || null) : null, // images only for pending (keeps it light)
    has_proof: !!x.proof_image,
    tenant_name: x.tenant_name, room_name: x.room_name, unit: x.unit || "kWh",
    kwh: x.kind === "electricity" && x.price_per_kwh ? Number((x.amount / x.price_per_kwh).toFixed(2)) : null,
    created_at: x.created_at, decided_at: x.decided_at,
  }));
  res.json({ requests: data, pending: data.filter((d) => d.status === "pending").length });
});

// Owner approves: performs the top-up or rent payment, exactly like doing it manually.
app.post("/api/owner/payment-requests/:id/approve", requireOwner, (req, res) => {
  const pr = db.prepare("SELECT * FROM payment_requests WHERE id=? AND owner_id=?").get(req.params.id, req.subjectId);
  if (!pr) return res.status(404).json({ error: "Request not found" });
  if (pr.status !== "pending") return res.status(400).json({ error: "Already decided" });
  const room = db.prepare("SELECT * FROM rooms WHERE id=?").get(pr.room_id);
  if (!room) return res.status(404).json({ error: "Room not found" });

  if (pr.kind === "rent") {
    const period = (pr.period || currentPeriod()).slice(0, 7);
    db.prepare("INSERT INTO rent_payments (tenant_id, room_id, owner_id, period, amount, note, paid_at) VALUES (?,?,?,?,?,?,?)")
      .run(pr.tenant_id, pr.room_id, req.subjectId, period, pr.amount, "tenant proof approved", now());
  } else {
    const kwh = room.price_per_kwh ? pr.amount / room.price_per_kwh : 0;
    db.prepare("UPDATE rooms SET balance_kwh = balance_kwh + ? WHERE id = ?").run(kwh, room.id);
    const fresh = db.prepare("SELECT balance_kwh FROM rooms WHERE id = ?").get(room.id);
    const low = Number(process.env.LOW_BALANCE_KWH || 5);
    db.prepare("UPDATE rooms SET status = ? WHERE id = ?").run(fresh.balance_kwh <= low ? "low" : "ok", room.id);
    db.prepare("INSERT INTO transactions (room_id, tenant_id, type, idr_amount, kwh_amount, note, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(room.id, pr.tenant_id, "topup", pr.amount, kwh, "tenant proof approved", now());
    releaseIfPaid(room.id); // host confirmed payment -> unlock power immediately
  }
  db.prepare("UPDATE payment_requests SET status='approved', decided_at=? WHERE id=?").run(now(), pr.id);
  res.json({ ok: true });
});

// Owner rejects with an optional reason.
app.post("/api/owner/payment-requests/:id/reject", requireOwner, (req, res) => {
  const pr = db.prepare("SELECT * FROM payment_requests WHERE id=? AND owner_id=?").get(req.params.id, req.subjectId);
  if (!pr) return res.status(404).json({ error: "Request not found" });
  if (pr.status !== "pending") return res.status(400).json({ error: "Already decided" });
  db.prepare("UPDATE payment_requests SET status='rejected', reject_reason=?, decided_at=? WHERE id=?")
    .run(req.body?.reason || null, now(), pr.id);
  res.json({ ok: true });
});

/* ======================================================================
   SUPER-ADMIN (master console) — you, above all owners
   ====================================================================== */

// one-time: create the master login if none exists.
// Hardened: if SUPER_SETUP_SECRET is set (recommended), the request must include
// a matching secret — so nobody can claim the master account on a fresh database.
app.post("/api/super/setup", (req, res) => {
  const existing = db.prepare("SELECT COUNT(*) AS n FROM owners WHERE is_super = 1").get();
  if (existing.n > 0) return res.status(403).json({ error: "Master account already exists" });
  const needSecret = process.env.SUPER_SETUP_SECRET;
  if (needSecret && (req.body?.secret || "") !== needSecret)
    return res.status(403).json({ error: "Invalid setup secret" });
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "username and password required" });
  const taken = db.prepare("SELECT 1 FROM owners WHERE username = ?").get(username);
  if (taken) return res.status(409).json({ error: "That username is already used — pick a different one for the master account" });
  db.prepare("INSERT INTO owners (username, pass_hash, is_super, created_at) VALUES (?,?,1,?)")
    .run(username, hash(password), now());
  res.json({ ok: true });
});

app.post("/api/super/login", (req, res) => {
  const { username, password, code } = req.body || {};
  const key = loginKey(req, "super:" + (username || ""));
  if (loginBlocked(key)) return res.status(429).json({ error: "Too many attempts. Please wait 15 minutes and try again." });
  const su = db.prepare("SELECT * FROM owners WHERE username = ? AND is_super = 1").get(username);
  if (!su || !verify(password, su.pass_hash)) {
    noteLoginFail(key);
    return res.status(401).json({ error: "Wrong username or password" });
  }
  // Second factor: if 2FA is on, a valid authenticator code is also required.
  if (su.totp_enabled) {
    if (!code) return res.status(401).json({ error: "2FA code required", need_2fa: true });
    if (!verifyTotp(su.totp_secret, code)) {
      noteLoginFail(key);
      return res.status(401).json({ error: "Wrong 2FA code", need_2fa: true });
    }
  }
  clearLoginFails(key);
  res.json({ token: createSession("super", su.id), username, twofa: !!su.totp_enabled });
});

// ---- master account security: 2FA + password ----
// Report whether 2FA is on.
app.get("/api/super/security", requireSuper, (req, res) => {
  const su = db.prepare("SELECT username, totp_enabled FROM owners WHERE id = ?").get(req.subjectId);
  res.json({ username: su.username, twofa_enabled: !!su.totp_enabled });
});
// Begin 2FA setup: generate a secret + otpauth URL to add to the authenticator app.
app.post("/api/super/2fa/begin", requireSuper, (req, res) => {
  const su = db.prepare("SELECT username FROM owners WHERE id = ?").get(req.subjectId);
  const secret = generateSecret();
  db.prepare("UPDATE owners SET totp_secret = ?, totp_enabled = 0 WHERE id = ?").run(secret, req.subjectId);
  res.json({ secret, otpauth_url: otpauthURL(su.username, secret) });
});
// Confirm the first code to turn 2FA on.
app.post("/api/super/2fa/enable", requireSuper, (req, res) => {
  const su = db.prepare("SELECT totp_secret FROM owners WHERE id = ?").get(req.subjectId);
  if (!su.totp_secret) return res.status(400).json({ error: "Start 2FA setup first" });
  if (!verifyTotp(su.totp_secret, req.body?.code)) return res.status(400).json({ error: "That code didn't match — try the current 6-digit code" });
  db.prepare("UPDATE owners SET totp_enabled = 1 WHERE id = ?").run(req.subjectId);
  res.json({ ok: true });
});
// Turn 2FA off (requires a current code so only the real owner can).
app.post("/api/super/2fa/disable", requireSuper, (req, res) => {
  const su = db.prepare("SELECT totp_secret, totp_enabled FROM owners WHERE id = ?").get(req.subjectId);
  if (su.totp_enabled && !verifyTotp(su.totp_secret, req.body?.code)) return res.status(400).json({ error: "Enter your current 2FA code to turn it off" });
  db.prepare("UPDATE owners SET totp_enabled = 0, totp_secret = NULL WHERE id = ?").run(req.subjectId);
  res.json({ ok: true });
});
// Change the master password — requires the current password, and a 2FA code if enabled.
app.post("/api/super/change-password", requireSuper, (req, res) => {
  const { current, new_password, code } = req.body || {};
  const su = db.prepare("SELECT pass_hash, totp_secret, totp_enabled FROM owners WHERE id = ?").get(req.subjectId);
  if (!verify(current || "", su.pass_hash)) return res.status(401).json({ error: "Current password is wrong" });
  if (su.totp_enabled && !verifyTotp(su.totp_secret, code)) return res.status(401).json({ error: "Enter your current 2FA code" });
  if (!new_password || String(new_password).length < 6) return res.status(400).json({ error: "New password must be at least 6 characters" });
  db.prepare("UPDATE owners SET pass_hash = ? WHERE id = ?").run(hash(new_password), req.subjectId);
  res.json({ ok: true });
});

// list every owner with a quick summary
app.get("/api/super/owners", requireSuper, (_req, res) => {
  const owners = db.prepare("SELECT id, username, display_name, created_at FROM owners WHERE COALESCE(is_super,0)=0 ORDER BY id").all();
  const data = owners.map((o) => {
    const rooms = db.prepare("SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ?").get(o.id).n;
    const tenants = db.prepare("SELECT COUNT(*) AS n FROM tenants t JOIN rooms r ON t.room_id=r.id WHERE r.owner_id = ? AND t.status='active'").get(o.id).n;
    const tuya = !!db.prepare("SELECT tuya_access_id FROM owners WHERE id = ?").get(o.id)?.tuya_access_id;
    return { id: o.id, username: o.username, display_name: o.display_name, rooms, tenants, tuya };
  });
  res.json({ owners: data });
});

// rooms for one owner (master console expands these)
app.get("/api/super/owners/:id/rooms", requireSuper, (req, res) => {
  const rooms = db.prepare("SELECT * FROM rooms WHERE owner_id = ? ORDER BY id").all(req.params.id);
  const data = rooms.map((r) => {
    const tenant = db.prepare("SELECT name FROM tenants WHERE room_id = ? AND status='active'").get(r.id);
    return {
      id: r.id, name: r.name,
      balance_kwh: Number((r.balance_kwh || 0).toFixed(2)),
      status: r.status, is_on: !!r.is_on,
      tenant: tenant ? tenant.name : null,
    };
  });
  res.json({ rooms: data });
});

// create a new owner account
app.post("/api/super/owners", requireSuper, (req, res) => {
  const { username, password, display_name } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "username and password required" });
  const taken = db.prepare("SELECT 1 FROM owners WHERE username = ?").get(username);
  if (taken) return res.status(409).json({ error: "That username is taken" });
  const info = db.prepare("INSERT INTO owners (username, pass_hash, display_name, is_super, created_at) VALUES (?,?,?,0,?)")
    .run(username, hash(password), display_name || username, now());
  res.json({ ok: true, id: info.lastInsertRowid });
});

// delete an owner and everything under them
app.delete("/api/super/owners/:id", requireSuper, (req, res) => {
  const id = req.params.id;
  const rooms = db.prepare("SELECT id FROM rooms WHERE owner_id = ?").all(id);
  for (const r of rooms) db.prepare("DELETE FROM tenants WHERE room_id = ?").run(r.id);
  db.prepare("DELETE FROM rooms WHERE owner_id = ?").run(id);
  db.prepare("DELETE FROM owners WHERE id = ? AND COALESCE(is_super,0)=0").run(id);
  res.json({ ok: true });
});

// "open" an owner: mint an owner session so you can run their console directly
app.post("/api/super/owners/:id/open", requireSuper, (req, res) => {
  const owner = db.prepare("SELECT id, username FROM owners WHERE id = ? AND COALESCE(is_super,0)=0").get(req.params.id);
  if (!owner) return res.status(404).json({ error: "Owner not found" });
  res.json({ token: createSession("owner", owner.id), username: owner.username });
});

// reset an owner's password
app.post("/api/super/owners/:id/reset-password", requireSuper, (req, res) => {
  const owner = db.prepare("SELECT id FROM owners WHERE id = ? AND COALESCE(is_super,0)=0").get(req.params.id);
  if (!owner) return res.status(404).json({ error: "Owner not found" });
  const { password } = req.body || {};
  if (!password || String(password).length < 4) return res.status(400).json({ error: "Password must be at least 4 characters" });
  db.prepare("UPDATE owners SET pass_hash = ? WHERE id = ?").run(hash(password), owner.id);
  res.json({ ok: true });
});

/* ---------------- backups (super-admin) ---------------- */
// List the snapshots currently on the server.
app.get("/api/super/backups", requireSuper, (_req, res) => {
  let files = [];
  try {
    files = fs.readdirSync(BACKUP_DIR)
      .filter((f) => f.endsWith(".db"))
      .map((f) => {
        const st = fs.statSync(path.join(BACKUP_DIR, f));
        return { name: f, size: st.size, at: st.mtime.toISOString() };
      })
      .sort((a, b) => (a.at < b.at ? 1 : -1));
  } catch {}
  res.json({ backups: files, keep: KEEP_BACKUPS });
});

// Make a snapshot right now.
app.post("/api/super/backups/now", requireSuper, async (_req, res) => {
  const dest = await makeBackup("manual");
  if (!dest) return res.status(500).json({ error: "Backup failed" });
  res.json({ ok: true, name: path.basename(dest) });
});

// Download a specific snapshot to your own computer (off-site copy).
app.get("/api/super/backups/:name/download", requireSuper, (req, res) => {
  const name = path.basename(req.params.name || ""); // block path traversal
  if (!name.endsWith(".db")) return res.status(400).json({ error: "Bad file" });
  const full = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(full)) return res.status(404).json({ error: "Not found" });
  res.download(full, name);
});

/* ---------------- testing reset (super-admin) ---------------- */
// Wipe all operational data so testing can start clean. Owner logins are KEPT.
// A safety snapshot is taken first, so even this is recoverable.
app.post("/api/super/reset-data", requireSuper, async (req, res) => {
  const { confirm, password } = req.body || {};
  // 1) must type the confirm word
  if (confirm !== "RESET") return res.status(400).json({ error: "Type RESET to confirm" });
  // 2) must re-enter the super-admin password (checked on the server)
  const su = db.prepare("SELECT pass_hash FROM owners WHERE id = ? AND is_super = 1").get(req.subjectId);
  if (!su || !verify(String(password || ""), su.pass_hash))
    return res.status(401).json({ error: "Wrong password — reset cancelled" });

  await makeBackup("before-reset");
  const tables = ["consumption_log", "transactions", "payment_requests", "rent_payments", "expenses", "tenants", "rooms"];
  const counts = {};
  const wipe = db.transaction(() => {
    for (const t of tables) {
      try {
        counts[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
        db.prepare(`DELETE FROM ${t}`).run();
      } catch (e) { counts[t] = `skip: ${e.message}`; }
    }
    try { db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('rooms','tenants','transactions','rent_payments','payment_requests','expenses','consumption_log')").run(); } catch {}
  });
  wipe();
  console.log("[reset] operational data cleared by super-admin (password confirmed)");
  res.json({ ok: true, cleared: counts });
});

/* ---------- demo account (super-admin) ---------- */
// Spins up a throwaway owner pre-filled with realistic sample data, so you can
// show the app to a prospective landlord without touching any real records.
// Delete it (Delete owner) when you're done.
app.post("/api/super/demo", requireSuper, (req, res) => {
  const suffix = Math.floor(Math.random() * 9000 + 1000);
  const username = "demo" + suffix;
  const password = "demo" + suffix;
  const oid = db.prepare("INSERT INTO owners (username, pass_hash, display_name, cost_per_kwh, created_at) VALUES (?,?,?,?,?)")
    .run(username, hash(password), "DEMO — Sample Kos", 1400, now()).lastInsertRowid;
  const mkRoom = (name, balance, status, is_on) => db.prepare(
    "INSERT INTO rooms (owner_id, name, utility, unit, balance_kwh, price_per_kwh, status, is_on, device_online, created_at) VALUES (?,?,?,?,?,?,?,?,1,?)"
  ).run(oid, name, "electricity", "kWh", balance, 1500, status, is_on, now()).lastInsertRowid;
  const mkTenant = (roomId, name, months, rent, dueDay, deposit) => {
    const start = new Date(), end = new Date(); end.setMonth(end.getMonth() + months);
    db.prepare("INSERT INTO tenants (room_id, name, username, access_hash, rental_start, rental_end, rent_amount, rent_due_day, deposit, status, created_at) VALUES (?,?,?,?,?,?,?,?,?, 'active', ?)")
      .run(roomId, name, (name.toLowerCase() + suffix), hash(makeAccessCode()), start.toISOString(), end.toISOString(), rent, dueDay, deposit, now());
  };
  const topup = (roomId, idr, kwh) => db.prepare("INSERT INTO transactions (room_id, type, idr_amount, kwh_amount, note, created_at) VALUES (?,?,?,?,'demo',?)").run(roomId, "topup", idr, kwh, now());
  const r1 = mkRoom("Kamar 1", 42, "ok", 1);
  const r2 = mkRoom("Kamar 2", 3, "low", 1);
  const r3 = mkRoom("Kamar 3", 0, "out", 0);
  mkRoom("Kamar 4", 0, "out", 0); // left vacant on purpose
  mkTenant(r1, "Budi", 6, 750000, 1, 500000);
  mkTenant(r2, "Siti", 3, 800000, 5, 800000);
  mkTenant(r3, "Andi", 1, 700000, 10, 0);
  topup(r1, 100000, 66.7); topup(r2, 50000, 33.3); topup(r3, 100000, 66.7);
  const budi = db.prepare("SELECT id FROM tenants WHERE room_id=? LIMIT 1").get(r1);
  if (budi) db.prepare("INSERT INTO rent_payments (tenant_id, room_id, owner_id, period, amount, note, paid_at) VALUES (?,?,?,?,?,'demo',?)").run(budi.id, r1, oid, currentPeriod(), 750000, now());
  console.log("[demo] created demo owner", username);
  res.json({ ok: true, username, password });
});

// Restore from an uploaded backup .db file (drag-and-drop in the console).
app.post("/api/super/restore", requireSuper, express.raw({ type: () => true, limit: "120mb" }), async (req, res) => {
  const buf = req.body;
  if (!buf || !buf.length) return res.status(400).json({ error: "No file received" });
  // A real SQLite file starts with these 15 bytes.
  if (buf.subarray(0, 15).toString("latin1") !== "SQLite format 3")
    return res.status(400).json({ error: "That isn't a Sera backup. Use a .db file from the Backups list." });
  await makeBackup("before-restore"); // safety net first
  const tmp = path.join(BACKUP_DIR, `_restore-${Date.now()}.db`);
  try {
    fs.writeFileSync(tmp, buf);
    restoreFromDbFile(tmp);
    console.log("[restore] data restored from uploaded backup");
    res.json({ ok: true });
  } catch (e) {
    console.error("[restore] failed:", e.message);
    res.status(500).json({ error: "Restore failed: " + e.message });
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
});

// Surface real errors to the app instead of a generic 500, so problems are legible.
app.use((err, _req, res, _next) => {
  console.error("[error]", err.message);
  if (res.headersSent) return;
  res.status(err.type === "entity.too.large" ? 413 : 500).json({ error: err.message });
});

const PORT = process.env.PORT || 3000;

/* ======================================================================
   AUTOMATED BACKUPS
   A consistent snapshot of the database is written to /data/backups on a
   schedule (and before any data reset). NOTE: these live on the SAME Railway
   volume as the live DB — they protect against corruption, bad deploys and
   accidental data loss, but NOT against the whole volume being destroyed.
   For that, a super-admin can download a snapshot to their own computer.
   ====================================================================== */
const BACKUP_DIR = path.join(path.dirname(DB_PATH), "backups");
try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch {}
const KEEP_BACKUPS = Number(process.env.KEEP_BACKUPS || 14);

async function makeBackup(reason = "auto") {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const dest = path.join(BACKUP_DIR, `power-${stamp}-${reason}.db`);
    await db.backup(dest);
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith(".db")).sort();
    while (files.length > KEEP_BACKUPS) {
      const old = files.shift();
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch {}
    }
    console.log(`[backup] saved ${path.basename(dest)} — keeping ${files.length}`);
    return dest;
  } catch (e) {
    console.error("[backup] failed:", e.message);
    return null;
  }
}
function startBackups() {
  setTimeout(() => makeBackup("startup"), 15000);          // one soon after boot
  setInterval(() => makeBackup("daily"), 24 * 60 * 60 * 1000); // then every 24h
}

// Restore data from a backup .db file by copying its rows into the LIVE database.
// We work through the live connection (no file swap, no restart). Sessions are NOT
// restored, so the super-admin stays logged in. Only columns present in both the
// backup and the current schema are copied, so older backups still work.
function restoreFromDbFile(srcPath) {
  const src = new Database(srcPath, { readonly: true, fileMustExist: true });
  try {
    const tables = ["owners", "settings", "rooms", "tenants", "transactions", "consumption_log", "rent_payments", "payment_requests", "expenses"];
    const run = db.transaction(() => {
      for (const t of tables) {
        const exists = src.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
        if (!exists) continue;
        const destCols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
        const srcCols = src.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
        const cols = destCols.filter((c) => srcCols.includes(c));
        if (!cols.length) continue;
        const quoted = cols.map((c) => `"${c}"`).join(",");
        const rows = src.prepare(`SELECT ${quoted} FROM ${t}`).all();
        db.prepare(`DELETE FROM ${t}`).run();
        if (rows.length) {
          const ins = db.prepare(`INSERT INTO ${t} (${quoted}) VALUES (${cols.map(() => "?").join(",")})`);
          for (const r of rows) ins.run(...cols.map((c) => r[c]));
        }
      }
    });
    run();
  } finally {
    src.close();
  }
}

app.listen(PORT, () => {
  console.log(`[server] Sera API on port ${PORT}`);
  // Optional: provision the master account from environment secrets (most secure —
  // no public setup needed). Set SUPER_USERNAME and SUPER_PASSWORD in Railway.
  try {
    const has = db.prepare("SELECT COUNT(*) n FROM owners WHERE is_super = 1").get().n;
    if (!has && process.env.SUPER_USERNAME && process.env.SUPER_PASSWORD) {
      db.prepare("INSERT INTO owners (username, pass_hash, is_super, created_at) VALUES (?,?,1,?)")
        .run(process.env.SUPER_USERNAME, hash(process.env.SUPER_PASSWORD), now());
      console.log("[server] master account provisioned from environment");
    }
  } catch (e) { console.error("[server] super bootstrap failed:", e.message); }
  startMeter();
  startBackups();
});
