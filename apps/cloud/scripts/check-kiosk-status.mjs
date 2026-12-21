/**
 * Check relay node + kiosk status. Never prints secrets.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const secretsPath = path.resolve(__dirname, "../../../secrets.env");

function loadSecrets(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const i = trimmed.indexOf("=");
    out[trimmed.slice(0, i).trim()] = trimmed.slice(i + 1).trim();
  }
  return out;
}

async function callRelay({ relayUrl, bridgeSecret, method, pathName, siteId, actor, body }) {
  const rawBody = method === "GET" || body === undefined ? "" : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString("hex");
  const urlObj = new URL(`${relayUrl.replace(/\/+$/, "")}${pathName}`);
  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  const canonical = `${method}\n${urlObj.pathname}\n${timestamp}\n${nonce}\n${siteId}\n${actor}\n${bodyHash}`;
  const signature = crypto.createHmac("sha256", bridgeSecret).update(canonical, "utf8").digest("hex");

  const resp = await fetch(urlObj.toString(), {
    method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-adesk-timestamp": timestamp,
      "x-adesk-nonce": nonce,
      "x-adesk-signature": signature,
      "x-adesk-site-id": siteId,
      "x-adesk-actor": actor,
    },
    body: method === "GET" ? undefined : rawBody,
  });
  const text = await resp.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 300) };
  }
  return { status: resp.status, parsed };
}

const secrets = loadSecrets(secretsPath);
const relayUrl = secrets.ADESK_RELAY_URL;
const bridgeSecret = secrets.ADESK_BRIDGE_SECRET;
const siteId = secrets.ADESK_SITE_ID || process.env.ADESK_SITE_ID;
const actor = "check-kiosk";
const nodeId = secrets.ADESK_NODE_ID || process.env.ADESK_NODE_ID;
if (!relayUrl || !bridgeSecret || !siteId || !nodeId) {
  console.error("Missing required config: ADESK_RELAY_URL, ADESK_BRIDGE_SECRET, ADESK_SITE_ID, ADESK_NODE_ID");
  process.exit(1);
}

const tel = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
  siteId,
  actor,
  body: { method: "GET", path: "/api/telemetry" },
});
console.log("TELEMETRY", tel.status, tel.parsed?.ok);

const kiosk = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
  siteId,
  actor,
  body: { method: "GET", path: "/api/demo/kiosk/status" },
});
console.log("KIOSK_HTTP", kiosk.status, kiosk.parsed?.ok);
const inner = kiosk.parsed?.data?.data ?? kiosk.parsed?.data ?? kiosk.parsed;
console.log("KIOSK_STATE", JSON.stringify(inner));
