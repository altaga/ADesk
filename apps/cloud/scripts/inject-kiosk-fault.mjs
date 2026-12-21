/**
 * Inject demo kiosk fault. Never prints secrets.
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
  return { status: resp.status, parsed: await resp.json() };
}

const secrets = loadSecrets(secretsPath);
const relayUrl = secrets.ADESK_RELAY_URL;
const bridgeSecret = secrets.ADESK_BRIDGE_SECRET;
const siteId = secrets.ADESK_SITE_ID || process.env.ADESK_SITE_ID;
const actor = "demo-fault";
const nodeId = secrets.ADESK_NODE_ID || process.env.ADESK_NODE_ID;
if (!relayUrl || !bridgeSecret || !siteId || !nodeId) {
  console.error("Missing required config: ADESK_RELAY_URL, ADESK_BRIDGE_SECRET, ADESK_SITE_ID, ADESK_NODE_ID");
  process.exit(1);
}
const mode = process.argv[2] || "service_stopped";

const fault = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
  siteId,
  actor,
  body: { method: "POST", path: "/api/demo/kiosk/fault", payload: { mode } },
});
console.log("FAULT_OK", fault.parsed?.ok);
console.log("FAULT_DATA", JSON.stringify(fault.parsed?.data?.data ?? fault.parsed?.data ?? fault.parsed));

const st = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
  siteId,
  actor,
  body: { method: "GET", path: "/api/demo/kiosk/status" },
});
console.log("KIOSK_NOW", JSON.stringify(st.parsed?.data?.data ?? st.parsed?.data ?? st.parsed));
