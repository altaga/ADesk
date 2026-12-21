/**
 * One-shot verification: local Ollama via node proxy /api/chat/turn (board tools).
 * Loads ADESK_* from repo secrets.env; never prints secrets.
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
    throw new Error(`Non-JSON ${resp.status}: ${text.slice(0, 200)}`);
  }
  return { status: resp.status, parsed };
}

const secrets = loadSecrets(secretsPath);
const relayUrl = secrets.ADESK_RELAY_URL;
const bridgeSecret = secrets.ADESK_BRIDGE_SECRET;
if (!relayUrl || !bridgeSecret) {
  console.error("Missing ADESK_RELAY_URL or ADESK_BRIDGE_SECRET");
  process.exit(1);
}

const siteId = secrets.ADESK_SITE_ID || process.env.ADESK_SITE_ID;
const actor = "verify-local-board-op";
const nodeId = secrets.ADESK_NODE_ID || process.env.ADESK_NODE_ID;
if (!siteId || !nodeId) {
  console.error("Missing required config: ADESK_SITE_ID, ADESK_NODE_ID");
  process.exit(1);
}

const status = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "GET",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/status`,
  siteId,
  actor,
});
console.log("NODE_STATUS", status.status, status.parsed?.ok, status.parsed?.data?.connected ?? status.parsed?.data?.state);

const chat = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
  siteId,
  actor,
  body: {
    method: "POST",
    path: "/api/chat/turn",
    payload: {
      message:
        "List the workspace and read agent-reconnect.log using fenced list and read tools, then summarize what you find.",
      route_tier: "local_fast",
      history: [],
      system_context: "Prefer fenced list and read tools before answering.",
      model: "granite4.1:3b",
    },
  },
});

const data = chat.parsed?.data?.data ?? chat.parsed?.data ?? {};
const steps = data.tool_steps ?? [];
console.log("LOCAL_PROXY_STATUS", chat.status);
console.log("LOCAL_PROXY_OK", chat.parsed?.ok);
console.log("LOCAL_MODEL", data.model);
console.log("LOCAL_TIER", data.route_tier);
console.log("LOCAL_LATENCY_MS", data.latency_ms);
console.log("LOCAL_TOOL_STEPS", steps.length);
for (const s of steps.slice(0, 8)) {
  console.log(
    "LOCAL_STEP",
    s.tool,
    s.target,
    s.status,
    String(s.output ?? "")
      .slice(0, 160)
      .replace(/\n/g, " "),
  );
}
console.log(
  "LOCAL_REPLY_HEAD",
  String(data.reply ?? "")
    .slice(0, 280)
    .replace(/\n/g, " | "),
);

if (!chat.parsed?.ok || !data.model) {
  process.exit(3);
}
if (steps.length < 1 || !steps.some((s) => s.status === "ok")) {
  process.exit(4);
}
console.log("VERIFY_LOCAL_BOARD_OP", "PASS");
