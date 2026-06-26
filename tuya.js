// tuya.js
// Tuya Cloud OpenAPI client. Signing verified against Tuya's official v2 docs.
//
// Credentials now come from the app's own settings (entered on the Tuya setup
// screen) and fall back to environment variables if present. This lets the owner
// connect Tuya by pasting two keys — no server config needed.

import crypto from "node:crypto";
import { getSetting } from "./db.js";

const REGION_ENDPOINTS = {
  cn: "https://openapi.tuyacn.com", // China
  us: "https://openapi.tuyaus.com", // Americas / Western US
  eu: "https://openapi.tuyaeu.com", // Europe
  in: "https://openapi.tuyain.com", // India
};

const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// settings override env, so the owner can connect from inside the app
function getCreds() {
  const access_id = getSetting("tuya_access_id") || process.env.TUYA_ACCESS_ID || "";
  const access_secret =
    getSetting("tuya_access_secret") || process.env.TUYA_ACCESS_SECRET || "";
  const region = (getSetting("tuya_region") || process.env.TUYA_REGION || "us").toLowerCase();
  const endpoint = REGION_ENDPOINTS[region] || REGION_ENDPOINTS.us;
  return { access_id, access_secret, region, endpoint };
}

export function isTuyaConfigured() {
  const c = getCreds();
  return Boolean(c.access_id && c.access_secret);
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

let cachedToken = null; // { access_token, expiresAt, key }

async function fetchToken() {
  const { access_id, access_secret, endpoint } = getCreds();
  const t = Date.now().toString();
  const path = "/v1.0/token";
  const stringToSign = buildStringToSign("GET", path, { grant_type: 1 }, "");
  const sign = hmac256Upper(access_id + t + stringToSign, access_secret);
  const res = await fetch(`${endpoint}${path}?grant_type=1`, {
    method: "GET",
    headers: { client_id: access_id, sign, sign_method: "HMAC-SHA256", t, lang: "en" },
  });
  const json = await res.json();
  if (!json.success) throw new Error(`Tuya token error: ${json.code} ${json.msg}`);
  cachedToken = {
    access_token: json.result.access_token,
    expiresAt: Date.now() + (json.result.expire_time - 60) * 1000,
    key: access_id,
  };
  return cachedToken.access_token;
}

async function getToken() {
  const { access_id } = getCreds();
  if (cachedToken && cachedToken.key === access_id && Date.now() < cachedToken.expiresAt) {
    return cachedToken.access_token;
  }
  return fetchToken();
}

async function request(method, path, { query = {}, body = null } = {}) {
  const { access_id, access_secret, endpoint } = getCreds();
  if (!access_id || !access_secret) throw new Error("Tuya is not connected yet.");
  const access_token = await getToken();
  const t = Date.now().toString();
  const bodyString = body ? JSON.stringify(body) : "";
  const stringToSign = buildStringToSign(method, path, query, bodyString);
  const sign = hmac256Upper(access_id + access_token + t + stringToSign, access_secret);

  let url = `${endpoint}${path}`;
  const keys = Object.keys(query).sort();
  if (keys.length) url += "?" + keys.map((k) => `${k}=${query[k]}`).join("&");

  const res = await fetch(url, {
    method,
    headers: {
      client_id: access_id,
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
    if (json.code === 1010) cachedToken = null; // token expired; refresh next call
    throw new Error(`Tuya API error (${path}): ${json.code} ${json.msg}`);
  }
  return json.result;
}

// Returns the raw datapoint list, e.g. [{code:"switch",value:true}, ...]
export async function getDeviceStatus(deviceId) {
  return request("GET", `/v1.0/devices/${deviceId}/status`);
}

// Returns basic device info (name, online, category).
export async function getDeviceInfo(deviceId) {
  return request("GET", `/v1.0/devices/${deviceId}`);
}

// Send a command, e.g. sendCommand(id, "switch", false) cuts the relay.
export async function sendCommand(deviceId, code, value) {
  return request("POST", `/v1.0/devices/${deviceId}/commands`, {
    body: { commands: [{ code, value }] },
  });
}
