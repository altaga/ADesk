import type { Env } from "./env";
import { randomTokenHex, sha256Hex, timingSafeEqual, verifyBridgeHmac } from "./crypto";
import { getRequestId, jsonError, jsonOk, withSecurityHeaders } from "./http";
import { NodeRelay } from "./relay/NodeRelay";
import { AgentTaskDO } from "./relay/AgentTaskDO";
import { verifyFit } from "./a2a/fit";
import { handleJsonRpc } from "./a2a/jsonrpc";
import { guestProxyDecision, parseSharedNodeIds } from "./sharedNodes";
import { runWorkersAi, type ChatTurn, type CloudTier } from "./ai";
import { fetchViaDo, getRelayConnected, relayAnalysis } from "./a2a/diagnose";
import { isMissingNodeAi } from "./a2a/relayAnalysis";

// Re-export Durable Object classes so Wrangler can register them.
export { NodeRelay, AgentTaskDO };

const ALLOWED_PROXY_METHODS = new Set(["GET", "POST"]);
const MAX_BODY_BYTES = 128 * 1024;
const MAX_LIMIT = 100;

interface NodeRow {
  node_id: string;
  site_id: string;
  name: string;
  platform: string;
  arch: string;
  token_hash: string;
  last_seen_at: string | null;
  created_at: string;
}

interface PairingRow {
  code_hash: string;
  site_id: string;
  node_name: string;
  created_by: string;
  expires_at: string;
  claimed_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function validateNodePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\r") || rawPath.includes("\n")) {
    return null;
  }
  const qIdx = rawPath.indexOf("?");
  const pathname = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  if (!pathname.startsWith("/") || pathname.startsWith("//") || pathname.includes("://")) {
    return null;
  }
  const segments = pathname.split("/");
  if (segments.includes("..") || segments.includes(".")) {
    return null;
  }
  if (pathname !== "/health" && !pathname.startsWith("/api/")) {
    return null;
  }
  return rawPath;
}

async function forwardViaRelay(
  env: Env,
  nodeId: string,
  requestId: string,
  frame: { method: string; path: string; body?: string },
): Promise<Response> {
  const id = env.NODE_RELAY.idFromName(nodeId);
  const stub = env.NODE_RELAY.get(id);
  return stub.fetch("https://relay/proxy", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": requestId,
    },
    body: JSON.stringify({
      id: requestId,
      method: frame.method,
      path: frame.path,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-request-id": requestId,
      },
      body: frame.body ?? "",
    }),
  });
}

const NODE_COLUMNS = "node_id, site_id, name, platform, arch, token_hash, last_seen_at, created_at";

/** Load shared nodes by ID (at most a few; parseSharedNodeIds caps the list). */
async function loadNodesById(env: Env, nodeIds: string[]): Promise<NodeRow[]> {
  if (nodeIds.length === 0) {
    return [];
  }
  const placeholders = nodeIds.map(() => "?").join(", ");
  const result = await env.DB.prepare(`SELECT ${NODE_COLUMNS} FROM nodes WHERE node_id IN (${placeholders})`)
    .bind(...nodeIds)
    .all<NodeRow>();
  return result.results ?? [];
}

/** A guest site sees a shared node without the owner site's ID. */
function serializeNode(row: NodeRow, connected: boolean, access: { owned: boolean; shared: boolean }) {
  return {
    node_id: row.node_id,
    ...(access.owned ? { site_id: row.site_id } : {}),
    name: row.name,
    platform: row.platform,
    arch: row.arch,
    connected,
    shared: access.shared,
    last_seen_at: row.last_seen_at,
    created_at: row.created_at,
  };
}

// ─── A2A / Atlassian lifecycle helpers ───────────────────────────────────────

function resolveForgeAppAri(env: Env): string {
  return env.FORGE_APP_ARI?.trim() ?? "";
}

/** GET /.well-known/agent.json — A2A Agent Card */
function handleAgentCard(requestId: string, origin: string): Response {
  return new Response(
    JSON.stringify({
      schema_version: "0.0.1",
      name: "ADesk EdgeOps",
      description:
        "Autonomous Edge & OTA Executor for Jira work items. Diagnoses paired Jetson/M5Core edge nodes, previews firmware diffs under single-step HITL approval, and resolves incidents to Done.",
      url: `${origin}/a2a/json-rpc`,
      version: "1.0.0",
      capabilities: {
        streaming: false,
        pushNotifications: false,
        stateTransitionHistory: false,
      },
      skills: [
        {
          id: "edge-diagnose",
          name: "Edge Node Diagnosis",
          description:
            "Fetches real telemetry and kiosk status from paired edge nodes; requests human authorization for recovery actions.",
          tags: ["edge", "telemetry", "kiosk", "adesk"],
        },
      ],
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-request-id": requestId,
        "cache-control": "public, max-age=300",
      },
    },
  );
}

// ─── Main route handler ───────────────────────────────────────────────────────

async function handleRoute(request: Request, env: Env, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  if (path === "/health" && method === "GET") {
    return jsonOk({ service: "adesk-relay", status: "healthy" }, requestId);
  }

  // ─── A2A Agent Card ────────────────────────────────────────────────────────
  if (path === "/.well-known/agent.json" && method === "GET") {
    return handleAgentCard(requestId, url.origin);
  }

  // ─── A2A JSON-RPC endpoint (FIT auth) ─────────────────────────────────────
  if (path === "/a2a/json-rpc" && method === "POST") {
    const ari = resolveForgeAppAri(env);
    const fitResult = await verifyFit(request, ari);
    if (!fitResult.ok) {
      console.log(
        JSON.stringify({
          level: "warn",
          msg: "a2a_fit_rejected",
          requestId,
          status: fitResult.status,
          reason: fitResult.message,
        }),
      );
      return jsonError("UNAUTHORIZED", fitResult.message, requestId, fitResult.status);
    }
    // Clone to allow body re-read inside handleJsonRpc.
    return handleJsonRpc(request.clone(), fitResult.claims, env);
  }

  // ─── Atlassian lifecycle endpoints (HMAC bridge auth) ─────────────────────
  // These are called by Forge function triggers using the existing HMAC bridge.
  // Note: spec requested FIT here; using HMAC is equivalent since both prove
  // the caller is the Forge app. Revisit if direct remote lifecycle triggers
  // become available in Forge manifest.

  if (path === "/atlassian/installed" && method === "POST") {
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return jsonError("PAYLOAD_TOO_LARGE", "Request body exceeds limit.", requestId, 413);
    }
    const auth = await verifyBridgeHmac(request, rawBody, env.ADESK_BRIDGE_SECRET, env.DB);
    if (!auth.ok) {
      return jsonError(auth.code, auth.message, requestId, auth.status);
    }

    let body: { cloudId?: unknown; siteUrl?: unknown; productType?: unknown };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      return jsonError("INVALID_JSON", "Malformed JSON payload.", requestId, 400);
    }

    // The signed site is the authority; a body that names another site is refused.
    const cloudId = auth.identity.siteId;
    if (body.cloudId !== undefined && body.cloudId !== cloudId) {
      return jsonError("SITE_MISMATCH", "cloudId does not match the signed site.", requestId, 403, { field: "cloudId" });
    }
    const siteUrl = typeof body.siteUrl === "string" ? body.siteUrl.trim().slice(0, 512) : null;
    const productType = typeof body.productType === "string" ? body.productType.trim().slice(0, 64) : "jira";

    await env.DB.prepare(
      `INSERT INTO jira_installations (installation_id, cloud_id, site_url, product_type, installed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(cloud_id) DO UPDATE SET site_url = excluded.site_url, product_type = excluded.product_type, installed_at = excluded.installed_at`,
    )
      .bind(randomTokenHex(8), cloudId, siteUrl, productType, nowIso())
      .run();

    return jsonOk({ installed: true, cloudId }, requestId);
  }

  if (path === "/atlassian/pre-uninstall" && method === "POST") {
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return jsonError("PAYLOAD_TOO_LARGE", "Request body exceeds limit.", requestId, 413);
    }
    const auth = await verifyBridgeHmac(request, rawBody, env.ADESK_BRIDGE_SECRET, env.DB);
    if (!auth.ok) {
      return jsonError(auth.code, auth.message, requestId, auth.status);
    }

    let body: { cloudId?: unknown };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      return jsonError("INVALID_JSON", "Malformed JSON payload.", requestId, 400);
    }

    // The signed site is the authority; a body that names another site is refused.
    const cloudId = auth.identity.siteId;
    if (body.cloudId !== undefined && body.cloudId !== cloudId) {
      return jsonError("SITE_MISMATCH", "cloudId does not match the signed site.", requestId, 403, { field: "cloudId" });
    }
    await env.DB.prepare("DELETE FROM jira_installations WHERE cloud_id = ?").bind(cloudId).run();

    return jsonOk({ uninstalled: true, cloudId }, requestId);
  }

  // ─── WebSocket from edge node ──────────────────────────────────────────────
  if (path === "/ws/node" && method === "GET") {
    const nodeId = request.headers.get("x-node-id")?.trim() ?? "";
    const nodeToken = request.headers.get("x-node-token")?.trim() ?? "";
    if (!nodeId || !nodeToken) {
      return jsonError("UNAUTHORIZED", "Missing node credentials.", requestId, 401);
    }

    const row = await env.DB.prepare(
      "SELECT node_id, site_id, name, platform, arch, token_hash, last_seen_at, created_at FROM nodes WHERE node_id = ?",
    )
      .bind(nodeId)
      .first<NodeRow>();

    if (!row) {
      return jsonError("UNAUTHORIZED", "Unknown node identity.", requestId, 401);
    }

    const presentedHash = await sha256Hex(nodeToken);
    if (!timingSafeEqual(presentedHash, row.token_hash)) {
      return jsonError("UNAUTHORIZED", "Invalid node credentials.", requestId, 401);
    }

    await env.DB.prepare("UPDATE nodes SET last_seen_at = ? WHERE node_id = ?")
      .bind(nowIso(), nodeId)
      .run();

    const stubId = env.NODE_RELAY.idFromName(nodeId);
    const stub = env.NODE_RELAY.get(stubId);
    return stub.fetch(
      new Request("https://relay/connect", {
        method: "GET",
        headers: request.headers,
      }),
    );
  }

  // ─── Pairing claim (no auth — one-time code) ──────────────────────────────
  if (path === "/api/v1/nodes/pair/claim" && method === "POST") {
    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) {
      return jsonError("PAYLOAD_TOO_LARGE", "Request body exceeds limit.", requestId, 413);
    }

    let body: { code?: unknown; name?: unknown; platform?: unknown; arch?: unknown };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      return jsonError("INVALID_JSON", "Malformed JSON payload.", requestId, 400);
    }

    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    if (!/^[A-Z0-9-]{6,32}$/.test(code)) {
      return jsonError("INVALID_PAIRING_CODE", "Invalid pairing code format.", requestId, 400, {
        field: "code",
      });
    }

    const codeHash = await sha256Hex(code);
    const pairing = await env.DB.prepare(
      "SELECT code_hash, site_id, node_name, created_by, expires_at, claimed_at FROM pairing_codes WHERE code_hash = ?",
    )
      .bind(codeHash)
      .first<PairingRow>();

    if (!pairing || pairing.claimed_at !== null) {
      return jsonError("INVALID_PAIRING_CODE", "Pairing code is invalid or already used.", requestId, 401);
    }
    if (Date.parse(pairing.expires_at) < Date.now()) {
      return jsonError("PAIRING_CODE_EXPIRED", "Pairing code has expired.", requestId, 401);
    }

    const nodeId = `node_${randomTokenHex(8)}`;
    const nodeToken = `adk_${randomTokenHex(32)}`;
    const tokenHash = await sha256Hex(nodeToken);
    const createdAt = nowIso();
    const name =
      typeof body.name === "string" && body.name.trim().length > 0
        ? body.name.trim().slice(0, 64)
        : pairing.node_name;
    const platform =
      typeof body.platform === "string" && body.platform.trim().length > 0
        ? body.platform.trim().slice(0, 48)
        : "unknown";
    const arch =
      typeof body.arch === "string" && body.arch.trim().length > 0
        ? body.arch.trim().slice(0, 32)
        : "unknown";

    const claimUpdate = await env.DB.prepare(
      "UPDATE pairing_codes SET claimed_at = ?, claimed_node_id = ? WHERE code_hash = ? AND claimed_at IS NULL",
    )
      .bind(createdAt, nodeId, codeHash)
      .run();

    if (!claimUpdate.meta.changes || claimUpdate.meta.changes < 1) {
      return jsonError("INVALID_PAIRING_CODE", "Pairing code was already claimed.", requestId, 409);
    }

    await env.DB.prepare(
      `INSERT INTO nodes (node_id, site_id, name, platform, arch, token_hash, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(nodeId, pairing.site_id, name, platform, arch, tokenHash, createdAt, createdAt)
      .run();

    return jsonOk(
      {
        node_id: nodeId,
        site_id: pairing.site_id,
        name,
        node_token: nodeToken,
      },
      requestId,
      201,
    );
  }

  // ─── HMAC-authenticated /api/v1/* routes ──────────────────────────────────
  if (!path.startsWith("/api/v1/")) {
    return jsonError("NOT_FOUND", "Route not found.", requestId, 404);
  }

  const rawBody = method === "GET" || method === "HEAD" ? "" : await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError("PAYLOAD_TOO_LARGE", "Request body exceeds limit.", requestId, 413);
  }

  const auth = await verifyBridgeHmac(request, rawBody, env.ADESK_BRIDGE_SECRET, env.DB);
  if (!auth.ok) {
    return jsonError(auth.code, auth.message, requestId, auth.status);
  }
  const { siteId, actor } = auth.identity;

  // POST /api/v1/nodes/pair/start
  if (path === "/api/v1/nodes/pair/start" && method === "POST") {
    let body: { node_name?: unknown };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      return jsonError("INVALID_JSON", "Malformed JSON payload.", requestId, 400);
    }

    const nodeName =
      typeof body.node_name === "string" && body.node_name.trim().length > 0
        ? body.node_name.trim().slice(0, 64)
        : "edge-node";

    const rawCode = `ADK-${randomTokenHex(4).toUpperCase()}`;
    const codeHash = await sha256Hex(rawCode);
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    await env.DB.prepare(
      `INSERT INTO pairing_codes (code_hash, site_id, node_name, created_by, expires_at, claimed_at, claimed_node_id, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
    )
      .bind(codeHash, siteId, nodeName, actor, expiresAt, createdAt)
      .run();

    return jsonOk({ code: rawCode, node_name: nodeName, expires_at: expiresAt }, requestId, 201);
  }

  // GET /api/v1/nodes
  if (path === "/api/v1/nodes" && method === "GET") {
    const result = await env.DB.prepare(
      `SELECT ${NODE_COLUMNS} FROM nodes WHERE site_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
      .bind(siteId, MAX_LIMIT)
      .all<NodeRow>();

    const ownedRows = result.results ?? [];
    const sharedIds = parseSharedNodeIds(env.ADESK_SHARED_NODE_IDS);
    const orderedOwnedRows = [
      ...ownedRows.filter((row) => !sharedIds.has(row.node_id)),
      ...ownedRows.filter((row) => sharedIds.has(row.node_id)),
    ];
    const guestRows = await loadNodesById(
      env,
      [...sharedIds].filter((id) => !ownedRows.some((row) => row.node_id === id)),
    );
    const nodes = await Promise.all([
      ...orderedOwnedRows.map(async (row) =>
        serializeNode(row, await getRelayConnected(env, row.node_id), {
          owned: true,
          shared: sharedIds.has(row.node_id),
        }),
      ),
      ...guestRows.map(async (row) =>
        serializeNode(row, await getRelayConnected(env, row.node_id), { owned: false, shared: true }),
      ),
    ]);
    return jsonOk({ nodes }, requestId);
  }

  // POST /api/v1/nodes/:nodeId/proxy
  const proxyMatch = path.match(/^\/api\/v1\/nodes\/([A-Za-z0-9_-]{4,64})\/proxy$/);
  if (proxyMatch && method === "POST") {
    const nodeId = proxyMatch[1];
    const node = await env.DB.prepare(`SELECT ${NODE_COLUMNS} FROM nodes WHERE node_id = ?`)
      .bind(nodeId)
      .first<NodeRow>();

    // A node answers its own site, and a shared node also answers every other site as a
    // guest. Any other node looks the same as a missing one.
    const owned = node !== null && node.site_id === siteId;
    const guest = node !== null && !owned && parseSharedNodeIds(env.ADESK_SHARED_NODE_IDS).has(nodeId);
    if (!owned && !guest) {
      return jsonError("NOT_FOUND", "Node not found for this site.", requestId, 404);
    }

    let body: { method?: unknown; path?: unknown; payload?: unknown };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      return jsonError("INVALID_JSON", "Malformed JSON payload.", requestId, 400);
    }

    const targetMethod = typeof body.method === "string" ? body.method.trim().toUpperCase() : "GET";
    if (!ALLOWED_PROXY_METHODS.has(targetMethod)) {
      return jsonError("METHOD_NOT_ALLOWED", "Proxy method must be GET or POST.", requestId, 405, {
        field: "method",
      });
    }

    const rawTargetPath = typeof body.path === "string" ? body.path.trim() : "";
    const targetPath = validateNodePath(rawTargetPath);
    if (!targetPath) {
      return jsonError("FORBIDDEN_PATH", "Target node path is outside allowed routes.", requestId, 403, {
        field: "path",
      });
    }

    let payload = body.payload;
    if (guest) {
      const decision = guestProxyDecision(targetMethod, targetPath, payload);
      if (!decision.allowed) {
        return jsonError("SHARED_NODE_ROUTE_DENIED", decision.message, requestId, 403, { field: "path" });
      }
      payload = decision.payload;
    }

    const forwardedBody = payload === undefined ? "" : JSON.stringify(payload);

    // A node without cloud AI credentials cannot analyze; the relay does it, read-only.
    if (targetMethod === "POST" && targetPath === "/api/agent/analyze") {
      const reply = await fetchViaDo(env, nodeId, targetPath, "POST", forwardedBody);
      if (isMissingNodeAi(reply.status, reply.body)) {
        const analysis = await relayAnalysis(env, nodeId, payload);
        if (analysis) return jsonOk(analysis, requestId);
      }
      return new Response(reply.body, {
        status: reply.status,
        headers: { "content-type": "application/json; charset=utf-8", "x-request-id": requestId },
      });
    }

    return forwardViaRelay(env, nodeId, requestId, {
      method: targetMethod,
      path: targetPath,
      body: forwardedBody,
    });
  }

  // POST /api/v1/ai/complete (Cloudflare Workers AI Free Tier)
  if (path === "/api/v1/ai/complete" && method === "POST") {
    let body: {
      tier?: unknown;
      system?: unknown;
      messages?: unknown;
      max_tokens?: unknown;
    };
    try {
      body = JSON.parse(rawBody || "{}") as typeof body;
    } catch {
      return jsonError("INVALID_JSON", "Malformed JSON payload.", requestId, 400);
    }

    const tier: CloudTier = body.tier === "cloud_heavy" ? "cloud_heavy" : "cloud_fast";
    const maxSystemChars = tier === "cloud_heavy" ? 12000 : 6000;
    const maxMsgChars = tier === "cloud_heavy" ? 32000 : 3000;
    const systemPrompt = typeof body.system === "string" ? body.system.slice(0, maxSystemChars) : "";
    const formatted: ChatTurn[] = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
    let userTurns = 0;
    for (const m of (Array.isArray(body.messages) ? body.messages : []).slice(-12)) {
      if (m && typeof m === "object") {
        const rec = m as { role?: unknown; content?: unknown };
        if ((rec.role === "user" || rec.role === "assistant") && typeof rec.content === "string" && rec.content.trim()) {
          formatted.push({ role: rec.role, content: rec.content.slice(0, maxMsgChars) });
          userTurns += 1;
        }
      }
    }
    if (userTurns === 0) {
      return jsonError("VALIDATION_ERROR", "At least one message is required.", requestId, 400);
    }
    // Callers with a short deadline ask for a shorter reply; the tier limit always applies.
    const maxTokens =
      typeof body.max_tokens === "number" && Number.isInteger(body.max_tokens) && body.max_tokens >= 64
        ? body.max_tokens
        : undefined;

    try {
      const reply = await runWorkersAi(env, tier, formatted, maxTokens);
      if (!reply.content) {
        return jsonError("AI_EMPTY_RESPONSE", "Cloudflare Workers AI returned an empty response.", requestId, 502);
      }
      return jsonOk(
        { content: reply.content, route_tier: tier, model: reply.model, latency_ms: reply.latencyMs },
        requestId,
      );
    } catch {
      return jsonError(
        "AI_UNAVAILABLE",
        "The cloud model did not answer. Try again in a minute.",
        requestId,
        502,
        { retryable: true },
      );
    }
  }

  return jsonError("NOT_FOUND", "Route not found.", requestId, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = getRequestId(request);
    try {
      const response = await handleRoute(request, env, requestId);
      if (response.status === 101) {
        return response;
      }
      return withSecurityHeaders(response, request, env.ALLOWED_ORIGINS);
    } catch {
      const errResp = jsonError(
        "INTERNAL_ERROR",
        "An unexpected relay error occurred.",
        requestId,
        500,
      );
      return withSecurityHeaders(errResp, request, env.ALLOWED_ORIGINS);
    }
  },
};
