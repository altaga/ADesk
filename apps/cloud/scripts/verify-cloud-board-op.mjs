/**
 * One-shot verification: Workers AI (cloud_fast) then run fenced tools on a node.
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
const actor = "verify-cloud-board-op";
const nodeId = secrets.ADESK_NODE_ID || process.env.ADESK_NODE_ID;
if (!siteId || !nodeId) {
  console.error("Missing required config: ADESK_SITE_ID, ADESK_NODE_ID");
  process.exit(1);
}

const ai = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: "/api/v1/ai/complete",
  siteId,
  actor,
  body: {
    tier: "cloud_fast",
    system:
      "You are ADesk Edge Operator. To inspect the node you MUST emit fenced tools exactly like:\n```list\n.\n```\nand\n```read\nagent-reconnect.log\n```\nDo not invent file contents; emit the fences so tools can run.",
    messages: [
      {
        role: "user",
        content:
          "On kratos-jetson, list the workspace and read agent-reconnect.log. Emit the required fenced list and read tools.",
      },
    ],
  },
});

const aiData = ai.parsed?.data ?? {};
console.log("CLOUD_AI_STATUS", ai.status);
console.log("CLOUD_AI_OK", ai.parsed?.ok);
console.log("CLOUD_MODEL", aiData.model);
console.log("CLOUD_TIER", aiData.route_tier);
console.log("CLOUD_LATENCY_MS", aiData.latency_ms);
const content = String(aiData.content ?? "");
console.log("CLOUD_HAS_LIST_FENCE", /```list\s*\n/i.test(content));
console.log("CLOUD_HAS_READ_FENCE", /```read\s*\n/i.test(content));
console.log("CLOUD_CONTENT_HEAD", content.slice(0, 400).replace(/\n/g, " | "));

if (!content.trim()) {
  console.error("Cloud AI returned empty content");
  process.exit(2);
}

const tools = await callRelay({
  relayUrl,
  bridgeSecret,
  method: "POST",
  pathName: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
  siteId,
  actor,
  body: {
    method: "POST",
    path: "/api/tools/parse-and-run",
    payload: { text: content },
  },
});

const toolInner = tools.parsed?.data?.data ?? tools.parsed?.data ?? {};
const steps = toolInner.tool_steps ?? [];
console.log("BOARD_PROXY_STATUS", tools.status);
console.log("BOARD_PROXY_OK", tools.parsed?.ok);
console.log("BOARD_TOOL_STEPS", steps.length);
for (const s of steps.slice(0, 8)) {
  console.log(
    "BOARD_STEP",
    s.tool,
    s.target,
    s.status,
    String(s.output ?? "")
      .slice(0, 160)
      .replace(/\n/g, " "),
  );
}

if (!ai.parsed?.ok || !String(aiData.model ?? "").includes("@cf/")) {
  process.exit(3);
}
if (!tools.parsed?.ok || steps.length < 1) {
  process.exit(4);
}
console.log("VERIFY_CLOUD_BOARD_OP", "PASS");
