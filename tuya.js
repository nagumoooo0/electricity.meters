// tuya.js
// Minimal, correct Tuya Cloud OpenAPI client.
// Signing algorithm verified against Tuya's official docs (v2 signature).
//
// What this does:
//   - gets + caches an access token
//   - signs every request the way Tuya requires
//   - reads a device's status (so we can find its energy reading)
//   - sends a command to a device (so we can switch the relay ON / OFF)
//
// You only need to fill in 3 env vars (see .env.example):
//   TUYA_ACCESS_ID, TUYA_ACCESS_SECRET, TUYA_REGION

import crypto from "node:crypto";

const REGION_ENDPOINTS = {
  cn: "https://openapi.tuyacn.com", // China
  us: "https://openapi.tuyaus.com", // Americas / Western US
  eu: "https://openapi.tuyaeu.com", // Europe
  in: "https://openapi.tuyain.com", // India
};

const ACCESS_ID = process.env.TUYA_ACCESS_ID || "";
const ACCESS_SECRET = process.env.TUYA_ACCESS_SECRET || "";
const REGION = (process.env.TUYA_REGION || "us").toLowerCase();
const ENDPOINT = REGION_ENDPOINTS[REGION] || REGION_ENDPOINTS.us;

export const tuyaConfigured = Boolean(ACCESS_ID && ACCESS_SECRET);

const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function hmac256Upper(message, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(message, "utf8")
    .digest("hex")
    .toUpperCase();
}

// Build the canonical "stringToSign" Tuya expects:
//   METHOD \n contentSHA256 \n (signature headers, we use none) \n urlWithSortedQuery
function buildStringToSign(method, path, query, bodyString) {
  const contentSha256 = bodyString ? sha256Hex(bodyString) : EMPTY_BODY_SHA256;
  let url = path;
  const keys = Object.keys(query || {}).sort();
  if (keys.length) {
    url += "?" + keys.map((k) => `${k}=${query[k]}`).join("&");
  }
  return [method.toUpperCase(), contentSha256, "", url].join("\n");
}

let cachedToken = null; // { access_token, expiresAt }

async function fetchToken() {
  const t = Date.now().toString();
  const path = "/v1.0/token";
  const query = { grant_type: 1 };
  const stringToSign = buildStringToSign("GET", path, query, "");
  // Token requests sign with: client_id + t + stringToSign
  const sign = hmac256Upper(ACCESS_ID + t + stringToSign, ACCESS_SECRET);

  const res = await fetch(`${ENDPOINT}${path}?grant_type=1`, {
    method: "GET",
    headers: {
      client_id: ACCESS_ID,
      sign,
      sign_method: "HMAC-SHA256",
      t,
      lang: "en",
    },
  });
  const json = await res.json();
  if (!json.success) {
    throw new Error(`Tuya token error: ${json.code} ${json.msg}`);
  }
  cachedToken = {
    access_token: json.result.access_token,
    // refresh a minute before it actually expires
    expiresAt: Date.now() + (json.result.expire_time - 60) * 1000,
  };
  return cachedToken.access_token;
}

async function getToken() {
  if (cachedToken && Date.now() < cachedToken.expiresAt) {
    return cachedToken.access_token;
  }
  return fetchToken();
}

// Core signed request for business APIs (everything except token).
async function request(method, path, { query = {}, body = null } = {}) {
  if (!tuyaConfigured) {
    throw new Error("Tuya is not configured (set TUYA_ACCESS_ID / SECRET).");
  }
  const access_token = await getToken();
  const t = Date.now().toString();
  const bodyString = body ? JSON.stringify(body) : "";
  const stringToSign = buildStringToSign(method, path, query, bodyString);
  // Business requests sign with: client_id + access_token + t + stringToSign
  const sign = hmac256Upper(
    ACCESS_ID + access_token + t + stringToSign,
    ACCESS_SECRET
  );

  let url = `${ENDPOINT}${path}`;
  const keys = Object.keys(query).sort();
  if (keys.length) {
    url += "?" + keys.map((k) => `${k}=${query[k]}`).join("&");
  }

  const res = await fetch(url, {
    method,
    headers: {
      client_id: ACCESS_ID,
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
    // token expired mid-flight -> drop it and let the next call refresh
    if (json.code === 1010) cachedToken = null;
    throw new Error(`Tuya API error (${path}): ${json.code} ${json.msg}`);
  }
  return json.result;
}

// Returns the raw list of datapoints, e.g.
//   [ { code: "switch", value: true }, { code: "forward_energy_total", value: 12345 }, ... ]
export async function getDeviceStatus(deviceId) {
  return request("GET", `/v1.0/devices/${deviceId}/status`);
}

// Send a command. Example: setSwitch(id, "switch", false) turns the relay OFF.
export async function sendCommand(deviceId, code, value) {
  return request("POST", `/v1.0/devices/${deviceId}/commands`, {
    body: { commands: [{ code, value }] },
  });
}

export { ENDPOINT, REGION };
