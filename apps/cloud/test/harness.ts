/**
 * Runs the real Worker (router, D1 schema, both Durable Objects) in a local workerd.
 * Atlassian and Workers AI are the only stand-ins, and they exist only in this test process.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare, Response as MfResponse } from "miniflare";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const BRIDGE_SECRET = "test-bridge-secret-0123456789";
export const APP_ARI = "ari:cloud:ecosystem::app/00000000-0000-4000-8000-000000000000";
export const OWNER_SITE = "11111111-1111-4111-8111-111111111111";
export const JUDGE_SITE = "22222222-2222-4222-8222-222222222222";
export const SHARED_NODE = "node_0123456789abcdef";
export const PRIVATE_NODE = "node_fedcba9876543210";
const NODE_TOKEN = "adk_test";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export interface JiraCall {
  method: string;
  path: string;
  body: string;
}

export interface NodeRequest {
  id: string;
  method: string;
  path: string;
  body: string;
}
export type NodeHandler = (request: NodeRequest) => { status: number; body: unknown } | null;

export async function startRelay(options: { ai?: "answer" | "fail" } = {}) {
  const bundle = await build({
    entryPoints: [`${ROOT}/src/index.ts`],
    bundle: true,
    format: "esm",
    write: false,
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
  });
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };
  const jiraCalls: JiraCall[] = [];

  const mf = new Miniflare(convertV4MiniflareOptions({
    workers: [
      {
        name: "relay",
        modules: true,
        script: bundle.outputFiles[0].text,
        compatibilityDate: "2025-11-01",
        d1Databases: ["DB"],
        durableObjects: {
          NODE_RELAY: { className: "NodeRelay", useSQLite: true },
          AGENT_TASK: { className: "AgentTaskDO", useSQLite: true },
        },
        bindings: {
          ADESK_BRIDGE_SECRET: BRIDGE_SECRET,
          FORGE_APP_ARI: APP_ARI,
          ADESK_SHARED_NODE_IDS: SHARED_NODE,
          ALLOWED_ORIGINS: "",
        },
        serviceBindings: { AI: "ai" },
        outboundService: async (request) => {
          const url = new URL(request.url);
          if (url.hostname === "forge.cdn.prod.atlassian-dev.net") return MfResponse.json({ keys: [jwk] });
          if (url.hostname !== "api.atlassian.com") return new MfResponse("blocked", { status: 599 });
          jiraCalls.push({ method: request.method, path: url.pathname, body: await request.text() });
          if (url.pathname.endsWith("/transitions") && request.method === "GET") {
            return MfResponse.json({
              transitions: [
                { id: "21", name: "In Progress", to: { statusCategory: { key: "indeterminate" } } },
                { id: "31", name: "Done", to: { statusCategory: { key: "done" } } },
              ],
            });
          }
          if (request.method === "GET") {
            return MfResponse.json({
              fields: { summary: "Kiosk at the front desk is down", status: { statusCategory: { key: "new" } } },
            });
          }
          return new MfResponse("{}", { status: 201 });
        },
      },
      {
        name: "ai",
        modules: true,
        compatibilityDate: "2025-11-01",
        bindings: { MODE: options.ai ?? "answer" },
        script: `import { WorkerEntrypoint } from "cloudflare:workers";
          export default class extends WorkerEntrypoint {
            async run(model, input) {
              if (this.env.MODE === "fail") throw new Error("no capacity");
              return { response: "model=" + model + " max=" + input.max_tokens };
            }
          }`,
      },
    ],
  }));

  const db = await mf.getD1Database("DB", "relay");
  for (const file of readdirSync(`${ROOT}/migrations`).sort()) {
    const sql = readFileSync(`${ROOT}/migrations/${file}`, "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
  for (const [id, name] of [
    [SHARED_NODE, "shared"],
    [PRIVATE_NODE, "private"],
  ]) {
    await db
      .prepare("INSERT INTO nodes (node_id, site_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, OWNER_SITE, name, sha256(NODE_TOKEN), new Date().toISOString())
      .run();
  }

  const call = (path: string, init: Record<string, unknown> = {}) =>
    mf.dispatchFetch(`https://relay.test${path}`, init as never);

  /** A Forge-signed call, as `apps/forge/src/bridge.ts` makes it. */
  async function signed(
    site: string,
    method: string,
    path: string,
    body?: unknown,
    override: { secret?: string; timestamp?: number; nonce?: string } = {},
  ) {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(override.timestamp ?? Math.floor(Date.now() / 1000));
    const nonce = override.nonce ?? randomBytes(16).toString("hex");
    const canonical = [method, path, timestamp, nonce, site, "tester", sha256(raw)].join("\n");
    const response = await call(path, {
      method,
      headers: {
        "content-type": "application/json",
        "x-adesk-timestamp": timestamp,
        "x-adesk-nonce": nonce,
        "x-adesk-signature": createHmac("sha256", override.secret ?? BRIDGE_SECRET).update(canonical).digest("hex"),
        "x-adesk-site-id": site,
        "x-adesk-actor": "tester",
      },
      ...(method === "GET" ? {} : { body: raw }),
    });
    return { status: response.status, json: (await response.json()) as any };
  }

  const proxy = (site: string, node: string, method: string, path: string, payload?: unknown) =>
    signed(site, "POST", `/api/v1/nodes/${node}/proxy`, { method, path, payload });

  /** Connects a node over the real WebSocket route. */
  async function connectNode(nodeId: string, handler: NodeHandler, token = NODE_TOKEN) {
    const response = await call("/ws/node", {
      headers: { upgrade: "websocket", "x-node-id": nodeId, "x-node-token": token },
    });
    if (!response.webSocket) return { status: response.status, seen: [] as NodeRequest[] };
    const socket = response.webSocket;
    const seen: NodeRequest[] = [];
    socket.accept();
    socket.addEventListener("message", (event) => {
      const request = JSON.parse(String(event.data)) as NodeRequest;
      seen.push(request);
      const reply = handler(request) ?? { status: 404, body: { detail: "Not Found" } };
      socket.send(JSON.stringify({ id: request.id, status: reply.status, body: JSON.stringify(reply.body) }));
    });
    return { status: response.status, seen };
  }

  /** An A2A call with a Forge Invocation Token signed by the test key set. */
  async function a2a(site: string, method: string, params: unknown, claims: Record<string, unknown> = {}) {
    const token = await new SignJWT({
      app: { id: APP_ARI, installationId: `install-${site}`, apiBaseUrl: `https://api.atlassian.com/ex/jira/${site}` },
      context: { cloudId: site },
      principal: "account-1",
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer("forge/invocation-token")
      .setAudience(APP_ARI)
      .setExpirationTime("5m")
      .sign(privateKey);
    const response = await call("/a2a/json-rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-forge-oauth-user": "user-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await response.json()) as any;
  }

  return { url: await mf.ready, call, signed, proxy, connectNode, a2a, jiraCalls, stop: () => mf.dispose() };
}

/** The shared evaluation node: live readings, a kiosk service, and no cloud AI credentials. */
export function evaluationNode(state: { kiosk: "running" | "stopped"; starts?: boolean }): NodeHandler {
  return ({ method, path, body }) => {
    const ok = (data: unknown) => ({ status: 200, body: { ok: true, data } });
    const [route, query] = path.split("?");
    if (method === "GET") {
      if (route === "/api/telemetry") return ok({ hostname: "eval", os: "Linux", arch: "x86_64", cpu_percent: 3.5 });
      if (route === "/api/demo/kiosk/status") return ok({ state: state.kiosk, mode: state.kiosk === "running" ? "nominal" : "service_stopped" });
      if (route === "/api/ota/m5core/status") return ok({ pio_available: false });
      if (route === "/api/workspace/list") {
        const dir = decodeURIComponent(query.slice(5));
        return ok({ entries: dir === "." ? [{ type: "file", path: "runbook-notes.md" }] : [{ type: "file", path: `${dir}/ui.cpp` }] });
      }
      if (route === "/api/workspace/file") return ok({ content: "check the service" });
      return null;
    }
    if (route === "/api/agent/analyze") {
      return { status: 503, body: { detail: { code: "BRIDGE_SECRET_MISSING", message: "not configured" } } };
    }
    if (route === "/api/agent/execute-decision") {
      if (state.starts !== false) state.kiosk = "running";
      const request = JSON.parse(body) as { action_type: string; approval_id: string };
      return ok({ ok: true, action_type: request.action_type, result: { state: state.kiosk, pid: 42 } });
    }
    return null;
  };
}
