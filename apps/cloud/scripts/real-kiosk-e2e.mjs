/**
 * Real process kiosk E2E: status -> fault -> status -> recover -> status.
 * Never prints secrets.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const secrets = {};
for (const line of fs.readFileSync(path.resolve(__dirname, "../../../secrets.env"), "utf8").split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith("#") || !t.includes("=")) continue;
  const i = t.indexOf("=");
  secrets[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}

const relayUrl = secrets.ADESK_RELAY_URL;
const bridgeSecret = secrets.ADESK_BRIDGE_SECRET;
const siteId = secrets.ADESK_SITE_ID || process.env.ADESK_SITE_ID;
const actor = "real-kiosk-e2e";
const nodeId = secrets.ADESK_NODE_ID || process.env.ADESK_NODE_ID;
if (!relayUrl || !bridgeSecret || !siteId || !nodeId) {
  console.error("Missing required config: ADESK_RELAY_URL, ADESK_BRIDGE_SECRET, ADESK_SITE_ID, ADESK_NODE_ID");
  process.exit(1);
}

async function call(method, pathName, body) {
  const rawBody = body === undefined ? "" : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString("hex");
  const urlObj = new URL(`${relayUrl.replace(/\/+$/, "")}${pathName}`);
  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  const canonical = `${method}\n${urlObj.pathname}\n${timestamp}\n${nonce}\n${siteId}\n${actor}\n${bodyHash}`;
  const signature = crypto.createHmac("sha256", bridgeSecret).update(canonical, "utf8").digest("hex");
  const resp = await fetch(urlObj, {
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

async function proxy(method, path, payload) {
  return call("POST", `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`, {
    method,
    path,
    payload,
  });
}

function dataOf(res) {
  return res.parsed?.data?.data ?? res.parsed?.data ?? res.parsed;
}

const before = await proxy("GET", "/api/demo/kiosk/status");
console.log("BEFORE", JSON.stringify(dataOf(before)));

const fault = await proxy("POST", "/api/demo/kiosk/fault", { mode: "service_stopped" });
console.log("FAULT", JSON.stringify(dataOf(fault)));

await new Promise((r) => setTimeout(r, 500));
const mid = await proxy("GET", "/api/demo/kiosk/status");
console.log("AFTER_FAULT", JSON.stringify(dataOf(mid)));

const recover = await proxy("POST", "/api/demo/kiosk/recover", {});
console.log("RECOVER", JSON.stringify(dataOf(recover)));

await new Promise((r) => setTimeout(r, 800));
const after = await proxy("GET", "/api/demo/kiosk/status");
console.log("AFTER_RECOVER", JSON.stringify(dataOf(after)));

const midData = dataOf(mid);
const afterData = dataOf(after);
if (midData?.state !== "stopped") {
  console.error("FAIL: expected stopped after fault");
  process.exit(2);
}
if (afterData?.state !== "running" || !afterData?.pid) {
  console.error("FAIL: expected running process after recover");
  process.exit(3);
}
console.log("REAL_KIOSK_E2E", "PASS");
