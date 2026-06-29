// tuya.js
// Tuya Cloud OpenAPI client — now multi-owner aware.
// Each owner has their OWN Tuya keys (stored on their owners row), so every
// request is made with that owner's credentials. Signing verified vs Tuya v2 docs.

import crypto from "node:crypto";
import db from "./db.js";

const REGION_ENDPOINTS = {
  cn: "https://openapi.tuyacn.com",
  us: "https://openapi.tuyaus.com",
  eu: "https://openapi.tuyaeu.com",
  in: "https://openapi.tuyain.com",
};
const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// Build a creds object for a given owner, or null if they haven't connected Tuya.
export function credsForOwner(ownerId) {
  if (!ownerId) return null;
  const o = db
    .prepare("SELECT tuya_access_id, tuya_access_secret, tuya_region FROM owners WHERE id = ?")
    .get(ownerId);
  if (!o || !o.tuya_access_id || !o.tuya_access_secret) return null;
  const region = (o.tuya_region || "us").toLowerCase();
  return {
    access_id: o.tuya_access_id,
    access_secret: o.tuya_access_secret,
    region,
    endpoint: REGION_ENDPOINTS[region] || REGION_ENDPOINTS.us,
  };
}

export function isTuyaConfigured(creds) {
  return Boolean(creds && creds.access_id && creds.access_secret);
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}
function hmac256Upper(message, secret) {
  return crypto.createHmac("sha256", secret).update(message, "utf8").digest("hex").toUpperCase();
}
function buildStringToSign(method, path, query, bodyString) {
  const contentSha256 = bodyString ? sha256Hex(bodyString) : EMPTY_BODY_SHA256;
  let url = path;
  const keys = Object.keys(query || {}).sort();
  if (keys.length) url += "?" + keys.map((k) => `${k}=${query[k]}`).join("&");
  return [method.toUpperCase(), contentSha256, "", url].join("\n");
}

const tokenCache = new Map(); // access_id -> { access_token, expiresAt }

async function fetchToken(creds) {
  const t = Date.now().toString();
  const stringToSign = buildStringToSign("GET", "/v1.0/token", { grant_type: 1 }, "");
  const sign = hmac256Upper(creds.access_id + t + stringToSign, creds.access_secret);
  const res = await fetch(`${creds.endpoint}/v1.0/token?grant_type=1`, {
    method: "GET",
    headers: { client_id: creds.access_id, sign, sign_method: "HMAC-SHA256", t, lang: "en" },
  });
  const json = await res.json();
  if (!json.success) throw new Error(`Tuya token error: ${json.code} ${json.msg}`);
  const entry = {
    access_token: json.result.access_token,
    expiresAt: Date.now() + (json.result.expire_time - 60) * 1000,
  };
  tokenCache.set(creds.access_id, entry);
  return entry.access_token;
}
async function getToken(creds) {
  const c = tokenCache.get(creds.access_id);
  if (c && Date.now() < c.expiresAt) return c.access_token;
  return fetchToken(creds);
}

async function request(creds, method, path, { query = {}, body = null } = {}) {
  if (!isTuyaConfigured(creds)) throw new Error("Tuya is not connected for this owner.");
  const access_token = await getToken(creds);
  const t = Date.now().toString();
  const bodyString = body ? JSON.stringify(body) : "";
  const stringToSign = buildStringToSign(method, path, query, bodyString);
  const sign = hmac256Upper(creds.access_id + access_token + t + stringToSign, creds.access_secret);

  let url = `${creds.endpoint}${path}`;
  const keys = Object.keys(query).sort();
  if (keys.length) url += "?" + keys.map((k) => `${k}=${query[k]}`).join("&");

  const res = await fetch(url, {
    method,
    headers: {
      client_id: creds.access_id,
      access_token,
      sign,
      sign_method: "HMAC-SHA256",
      t,
      lang: "en",
      "Content-Type": "application/json",
    },
    body: bodyString || undefined,
  });
  const json = await res.json();
  if (!json.success) {
    if (json.code === 1010) tokenCache.delete(creds.access_id);
    throw new Error(`Tuya API error (${path}): ${json.code} ${json.msg}`);
  }
  return json.result;
}

export async function getDeviceStatus(creds, deviceId) {
  return request(creds, "GET", `/v1.0/devices/${deviceId}/status`);
}
export async function getDeviceInfo(creds, deviceId) {
  return request(creds, "GET", `/v1.0/devices/${deviceId}`);
}
export async function sendCommand(creds, deviceId, code, value) {
  return request(creds, "POST", `/v1.0/devices/${deviceId}/commands`, {
    body: { commands: [{ code, value }] },
  });
}

// Discover every device linked to this owner's Tuya account (paginated).
export async function listDevices(creds) {
  const out = [];
  let lastRowKey = "";
  for (let page = 0; page < 6; page++) {
    const query = { page_size: 100 };
    if (lastRowKey) query.last_row_key = lastRowKey;
    let r;
    try {
      r = await request(creds, "GET", "/v1.0/iot-01/associated-users/devices", { query });
    } catch (e) {
      if (out.length) break;      // partial result is still useful
      throw e;
    }
    const batch = r.devices || r.list || [];
    for (const d of batch) out.push(d);
    if (!r.has_more) break;
    lastRowKey = r.last_row_key || "";
    if (!lastRowKey) break;
  }
  return out;
}

// Map Tuya category codes to a friendly device kind.
export function deviceKind(category = "") {
  const c = String(category).toLowerCase();
  if (["dlq", "zndb", "cz", "pc", "tdq"].includes(c)) return "breaker";   // breaker / meter / socket
  if (["ms", "jtmspro", "mc", "menyuo", "bxx", "jwbj", "ckqds", "videolock"].some((x) => c.includes(x))) return "lock";
  if (["kg", "tgkg", "cjkg"].includes(c)) return "switch";
  if (["wsdcg", "ldcg", "sj", "rqbj", "ywbj"].includes(c)) return "sensor";
  return "other";
}
