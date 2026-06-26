// auth.js
// Password / access-code hashing (scrypt, no external deps) and session tokens.

import crypto from "node:crypto";
import db, { now } from "./db.js";

const DAY = 24 * 60 * 60 * 1000;

export function hash(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(secret, salt, 32).toString("hex");
  return `${salt}:${derived}`;
}

export function verify(secret, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, derived] = stored.split(":");
  const check = crypto.scryptSync(secret, salt, 32).toString("hex");
  // constant-time compare
  const a = Buffer.from(derived, "hex");
  const b = Buffer.from(check, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createSession(role, subjectId, days = 30) {
  const token = crypto.randomBytes(32).toString("hex");
  const expires_at = new Date(Date.now() + days * DAY).toISOString();
  db.prepare(
    "INSERT INTO sessions (token, role, subject_id, expires_at) VALUES (?,?,?,?)"
  ).run(token, role, subjectId, expires_at);
  return token;
}

export function readSession(token) {
  if (!token) return null;
  const row = db.prepare("SELECT * FROM sessions WHERE token = ?").get(token);
  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) {
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    return null;
  }
  return row;
}

// Express middleware factory. requireRole("owner") or requireRole("tenant").
export function requireRole(role) {
  return (req, res, next) => {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const session = readSession(token);
    if (!session || session.role !== role) {
      return res.status(401).json({ error: "Not authorized" });
    }
    req.subjectId = session.subject_id;
    next();
  };
}

// Generate a short, human-friendly access code for a tenant (e.g. "8KD4P2").
export function makeAccessCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no confusing 0/O/1/I
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += chars[crypto.randomInt(chars.length)];
  }
  return out;
}

export { now };
