/**
 * Edge-node diagnosis & autonomous Jetson code-analysis helper for AgentTaskDO.
 *
 * Lists online nodes from D1 for the given site, invokes `/api/agent/analyze`
 * on the paired Jetson (so the board inspects live telemetry, kiosk state,
 * M5Core firmware sources, and decides next actions with diff previews), and
 * falls back cleanly to telemetry/kiosk inspection on older edge nodes.
 *
 * Nodes paired with the site come first. Shared nodes (ADESK_SHARED_NODE_IDS) are the
 * fallback, and on a shared node a guest site only gets the kiosk recovery proposal.
 */

import { runWorkersAi } from "../ai";
import type { Env } from "../env";
import { analysisRequestFrom, analyzeFromRelay, isMissingNodeAi } from "./relayAnalysis";
import { GUEST_FIRMWARE_MESSAGE, isGuestDecisionAction, parseSharedNodeIds } from "../sharedNodes";

interface NodeRow {
  node_id: string;
  site_id: string;
  name: string;
  platform: string;
  arch: string;
  last_seen_at: string | null;
}

export interface ProxiedResponse {
  ok: boolean;
  status: number;
  body: string;
}

export interface ProposedDecision {
  action: string;
  endpoint: string;
  nodeId?: string;
  payload?: Record<string, unknown>;
  summary?: string;
}

export interface IssueDiagnosisContext {
  issueKey?: string;
  summary?: string;
  description?: string;
  userPrompt?: string;
}

export interface DiagnosisResult {
  summary: string;
  needsAuth: boolean;
  authMessage?: string;
  nodes: Array<{ node_id: string; name: string; connected: boolean }>;
  proposed?: ProposedDecision;
}

interface AgentAnalyzeData {
  category?: string;
  analysis?: string;
  inspected_files?: string[];
  decision?: string;
  needs_approval?: boolean;
  proposed_action?: {
    action_type?: string;
    rel_path?: string;
    instruction?: string;
    target_host?: string;
    summary?: string;
    risk?: string;
  } | null;
  diff_preview?: {
    rel_path?: string;
    diff?: string;
    error?: unknown;
  } | null;
  telemetry?: {
    hostname?: string;
    os?: string;
    arch?: string;
    cpu_percent?: number;
    memory_percent?: number;
    disk_percent?: number;
    uptime_seconds?: number;
  };
  kiosk?: { state?: string; mode?: string };
  m5core?: {
    pio_ready?: boolean;
    effective_target_host?: string;
    network?: { host?: string; resolved_ip?: string | null; reachable?: boolean };
  };
  llm?: { model?: string; latency_ms?: number };
}

// ─── Relay helpers (also used by AgentTaskDO) ────────────────────────────────

export async function getRelayConnected(env: Env, nodeId: string): Promise<boolean> {
  try {
    const id = env.NODE_RELAY.idFromName(nodeId);
    const stub = env.NODE_RELAY.get(id);
    const resp = await stub.fetch("https://relay/status");
    if (!resp.ok) return false;
    const data = (await resp.json()) as { connected?: boolean };
    return Boolean(data.connected);
  } catch {
    return false;
  }
}

/**
 * Proxy a request through the NodeRelay Durable Object to the edge node.
 * The node agent adds the local bearer token before forwarding to edge-api.
 */
export async function fetchViaDo(
  env: Env,
  nodeId: string,
  path: string,
  method = "GET",
  body = "",
): Promise<ProxiedResponse> {
  try {
    const requestId = crypto.randomUUID();
    const id = env.NODE_RELAY.idFromName(nodeId);
    const stub = env.NODE_RELAY.get(id);
    const resp = await stub.fetch("https://relay/proxy", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": requestId },
      body: JSON.stringify({
        id: requestId,
        method,
        path,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-request-id": requestId,
        },
        body,
      }),
    });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, body: text };
  } catch (err) {
    return { ok: false, status: 503, body: String(err) };
  }
}

/** Read-only analysis run by the relay for a node that has no cloud AI credentials. */
export async function relayAnalysis(
  env: Env,
  nodeId: string,
  payload: unknown,
): Promise<Record<string, unknown> | null> {
  return analyzeFromRelay(
    (path) => fetchViaDo(env, nodeId, path),
    ({ system, prompt }) =>
      runWorkersAi(
        env,
        "cloud_heavy",
        [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        700,
      ),
    analysisRequestFrom(payload),
  );
}

// ─── Main diagnosis ───────────────────────────────────────────────────────────

export async function runDiagnosis(
  env: Env,
  siteId: string,
  issueKey?: string,
  issueContext?: IssueDiagnosisContext,
): Promise<DiagnosisResult> {
  const result = await env.DB.prepare(
    "SELECT node_id, site_id, name, platform, arch, last_seen_at FROM nodes WHERE site_id = ? ORDER BY last_seen_at DESC LIMIT 10",
  )
    .bind(siteId)
    .all<NodeRow>();

  const ownedRows = result.results ?? [];
  const sharedIds = parseSharedNodeIds(env.ADESK_SHARED_NODE_IDS);
  const guestIds = [...sharedIds].filter((id) => !ownedRows.some((row) => row.node_id === id));
  const guestRows = guestIds.length
    ? ((
        await env.DB.prepare(
          `SELECT node_id, site_id, name, platform, arch, last_seen_at FROM nodes WHERE node_id IN (${guestIds
            .map(() => "?")
            .join(", ")})`,
        )
          .bind(...guestIds)
          .all<NodeRow>()
      ).results ?? [])
    : [];
  const rows = [
    ...ownedRows.filter((row) => !sharedIds.has(row.node_id)),
    ...ownedRows.filter((row) => sharedIds.has(row.node_id)),
    ...guestRows,
  ];
  if (rows.length === 0) {
    return {
      summary:
        "No edge nodes are paired with this Atlassian site. Pair a node first from ADesk Fleet & Approvals.",
      needsAuth: false,
      nodes: [],
    };
  }

  const nodeInfos = await Promise.all(
    rows.map(async (row) => ({
      ...row,
      connected: await getRelayConnected(env, row.node_id),
    })),
  );

  const onlineNodes = nodeInfos.filter((n) => n.connected);
  if (onlineNodes.length === 0) {
    const names = nodeInfos.map((n) => n.name).join(", ");
    return {
      summary: `All paired edge nodes are offline: [${names}]. Verify the node agent service is running.`,
      needsAuth: false,
      nodes: nodeInfos.map((n) => ({ node_id: n.node_id, name: n.name, connected: false })),
    };
  }

  const target = onlineNodes[0];
  const guest = target.site_id !== siteId;

  // 1) Primary path: ask the Jetson autonomous code-analysis & decision engine.
  const analyzePayload = {
    issue_key: issueContext?.issueKey ?? issueKey ?? null,
    summary: issueContext?.summary ?? "",
    description: issueContext?.description ?? "",
    user_prompt: issueContext?.userPrompt ?? "",
    preview_codegen: true,
  };

  const analyzeRes = await fetchViaDo(
    env,
    target.node_id,
    "/api/agent/analyze",
    "POST",
    JSON.stringify(analyzePayload),
  );

  if (analyzeRes.ok) {
    try {
      const parsed = JSON.parse(analyzeRes.body) as { data?: AgentAnalyzeData };
      const data = parsed.data;
      if (data) {
        return restrictForGuest(formatAgentDecision(target, nodeInfos, data), guest);
      }
    } catch {
      // Fall through to legacy telemetry check if response was malformed.
    }
  } else if (isMissingNodeAi(analyzeRes.status, analyzeRes.body)) {
    const data = await relayAnalysis(env, target.node_id, analyzePayload);
    if (data) {
      return restrictForGuest(formatAgentDecision(target, nodeInfos, data as AgentAnalyzeData), guest);
    }
  }

  // 2) Fallback path for older edge nodes without /api/agent/analyze.
  return restrictForGuest(await runLegacyDiagnosis(env, target, nodeInfos), guest);
}

/**
 * A guest site on a shared node keeps only the kiosk recovery proposal, without device
 * fields. Firmware changes and OTA updates run only on nodes paired with the site.
 */
function restrictForGuest(result: DiagnosisResult, guest: boolean): DiagnosisResult {
  if (!guest || !result.proposed) {
    return result;
  }
  if (isGuestDecisionAction(result.proposed.action)) {
    const payload = result.proposed.payload ? { action_type: result.proposed.payload.action_type } : undefined;
    return { ...result, proposed: { ...result.proposed, payload } };
  }
  return {
    ...result,
    summary: `${result.summary}\n\n${GUEST_FIRMWARE_MESSAGE}`,
    needsAuth: false,
    authMessage: undefined,
    proposed: undefined,
  };
}

function formatAgentDecision(
  target: NodeRow,
  nodeInfos: Array<NodeRow & { connected: boolean }>,
  data: AgentAnalyzeData,
): DiagnosisResult {
  const tel = data.telemetry ?? {};
  const telLines = [
    `Node: ${target.name} (${String(tel.os ?? "?")} · ${String(tel.arch ?? "?")})`,
    `CPU: ${String(tel.cpu_percent ?? "?")}% | Memory: ${String(tel.memory_percent ?? "?")}% | Disk: ${String(tel.disk_percent ?? "?")}%`,
  ];
  if (data.m5core?.network?.resolved_ip) {
    telLines.push(
      `M5Core OTA target: ${data.m5core.network.resolved_ip} (${data.m5core.network.host ?? "caja-pasele.local"}) · PlatformIO ${data.m5core.pio_ready ? "ready" : "not ready"}`,
    );
  }
  if (data.kiosk?.state) {
    telLines.push(`Kiosk service: ${data.kiosk.state} (${data.kiosk.mode ?? "nominal"})`);
  }

  const inspected = (data.inspected_files ?? []).length
    ? (data.inspected_files ?? []).map((f) => `\`${f}\``).join(", ")
    : "_none_";

  const diffText = (data.diff_preview?.diff ?? "").trim();
  const diffSection = diffText
    ? `\n### Proposed diff preview\n\`\`\`diff\n${diffText.slice(0, 2400)}\n\`\`\``
    : "";

  const summary = [
    `## ADesk EdgeOps analysis · ${target.name}`,
    "",
    `### Analysis (${data.category ?? "diagnostics"})`,
    data.analysis || "_No analysis returned._",
    "",
    `**Inspected files:** ${inspected}`,
    `**Decision:** \`${data.decision ?? "no_action"}\``,
    "",
    "### Live posture",
    ...telLines.map((l) => `- ${l}`),
    diffSection,
  ]
    .filter(Boolean)
    .join("\n");

  const proposedAction = data.proposed_action ?? null;
  const needsAuth = Boolean(data.needs_approval) && Boolean(proposedAction?.action_type);

  let proposed: ProposedDecision | undefined;
  let authMessage: string | undefined;

  if (needsAuth && proposedAction?.action_type) {
    const actionType = proposedAction.action_type;
    proposed = {
      action: actionType,
      endpoint: "/api/agent/execute-decision",
      nodeId: target.node_id,
      summary: proposedAction.summary ?? `Execute ${actionType} on ${target.name}`,
      payload: {
        action_type: actionType,
        rel_path: proposedAction.rel_path ?? null,
        instruction: proposedAction.instruction ?? null,
        target_host: proposedAction.target_host ?? data.m5core?.effective_target_host ?? "caja-pasele.local",
      },
    };
    // Only firmware actions address a device; a service recovery must not carry one.
    if (actionType === "recover_kiosk") proposed.payload = { action_type: actionType };

    const isFirmwareOta = actionType === "firmware_ota";
    const pipelineSteps = isFirmwareOta
      ? [
          "**Approving this single request automatically runs the full pipeline on the Jetson without further prompts:**",
          proposedAction.rel_path ? `1. Apply the patch to \`${proposedAction.rel_path}\` (with automatic backup).` : "1. Prepare the current firmware.",
          "2. Build with PlatformIO (`env=ota`) — if compilation fails, the file is automatically rolled back.",
          `3. Push the firmware via wireless OTA to the M5Core at \`${proposedAction.target_host ?? data.m5core?.effective_target_host ?? "caja-pasele.local"}\`.`,
        ].join("\n")
      : `**Approving this single request runs on ${target.name}:** ${proposed.summary}`;

    authMessage = [
      summary,
      "",
      "## Single approval required (atomic execution)",
      `- **Action:** ${proposed.summary}`,
      `- **Type:** \`${actionType}\` (risk: ${proposedAction.risk ?? "medium"})`,
      proposedAction.rel_path ? `- **File:** \`${proposedAction.rel_path}\`` : null,
      proposedAction.target_host ? `- **Target device:** \`${proposedAction.target_host}\`` : null,
      "",
      pipelineSteps,
      "",
      "Reply **approve** to run it, or **reject** to cancel.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return {
    summary,
    needsAuth,
    authMessage,
    nodes: nodeInfos.map((n) => ({ node_id: n.node_id, name: n.name, connected: n.connected })),
    proposed,
  };
}

async function runLegacyDiagnosis(
  env: Env,
  target: NodeRow,
  nodeInfos: Array<NodeRow & { connected: boolean }>,
): Promise<DiagnosisResult> {
  const telRes = await fetchViaDo(env, target.node_id, "/api/telemetry");
  let telSummary = "";
  if (telRes.ok) {
    try {
      const parsed = JSON.parse(telRes.body) as { data?: Record<string, unknown> };
      const tel = parsed.data ?? {};
      telSummary = [
        `Node: ${target.name} (${String(tel["os"] ?? "?")} · ${String(tel["arch"] ?? "?")})`,
        `CPU: ${String(tel["cpu_percent"] ?? "?")}% | Memory: ${String(tel["memory_percent"] ?? "?")}%`,
        `Disk: ${String(tel["disk_percent"] ?? "?")}% used | Uptime: ${String(tel["uptime_seconds"] ?? "?")}s`,
      ].join("\n");
    } catch {
      telSummary = "Telemetry data could not be parsed.";
    }
  } else {
    telSummary = `Telemetry fetch failed (HTTP ${telRes.status}).`;
  }

  let kioskSummary = "";
  let needsAuth = false;
  let authMessage: string | undefined;
  let proposed: ProposedDecision | undefined;

  const kioskRes = await fetchViaDo(env, target.node_id, "/api/demo/kiosk/status");
  if (kioskRes.ok) {
    try {
      const parsed = JSON.parse(kioskRes.body) as { data?: { state?: string; mode?: string } };
      const kiosk = parsed.data ?? {};
      const state = String(kiosk["state"] ?? "unknown");
      const mode = String(kiosk["mode"] ?? "nominal");
      kioskSummary = `Kiosk service: ${state} (mode: ${mode})`;

      if (state === "stopped" || mode === "service_stopped") {
        needsAuth = true;
        authMessage = [
          "## Authorization required",
          "",
          "**Finding:** checkout/kiosk process is STOPPED on the edge board.",
          "**Risk:** service unavailable until an approved recovery runs.",
          "**Action:** reply `recover kiosk` here, or open **ADesk Edge Desk → Recover Kiosk**.",
          "",
          "No mutating action runs without your authorization.",
        ].join("\n");
        proposed = {
          action: "recover_kiosk",
          endpoint: "/api/demo/kiosk/recover",
          nodeId: target.node_id,
        };
      }
    } catch {
      kioskSummary = "The kiosk service status could not be parsed.";
    }
  } else if (kioskRes.status !== 404) {
    kioskSummary = `Kiosk service status unavailable (HTTP ${kioskRes.status}).`;
  }

  const summary = [
    `## ADesk EdgeOps Diagnosis · ${target.name}`,
    "",
    "### Board telemetry",
    telSummary || "_Telemetry unavailable_",
    "",
    kioskSummary ? `### Service posture\n${kioskSummary}` : null,
    "",
    needsAuth
      ? "### Next\nHuman authorization required before any remediation."
      : telRes.ok && kioskRes.ok
        ? "### Next\nNo remediation required: the node answers and its kiosk service is running."
        : "### Next\nThe diagnosis is incomplete because the node did not return every reading. Run it again.",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    summary,
    needsAuth,
    authMessage,
    nodes: nodeInfos.map((n) => ({ node_id: n.node_id, name: n.name, connected: n.connected })),
    proposed,
  };
}
