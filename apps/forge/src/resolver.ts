import Resolver from "@forge/resolver";
import {
  getJiraIssueContext,
  getTeamworkGraphContext,
  listRecentJiraIssues,
  postJiraAuditComment,
  postStructuredDiagnosticComment,
  searchConfluenceRunbooks,
  transitionJiraIssue,
} from "./atlassianContext";
import { callRelayApi } from "./bridge";
import {
  appendAuditStore,
  appendMessageStore,
  createApprovalStore,
  createChatStore,
  deleteChatStore,
  getApprovalStore,
  listApprovalsStore,
  listAuditStore,
  listChatsStore,
  listMessagesStore,
  updateApprovalStore,
} from "./store";

interface ForgeContextShape {
  cloudId?: string;
  accountId?: string;
  siteUrl?: string;
  extension?: {
    type?: string;
    issue?: {
      key?: string;
      id?: string;
      type?: string;
    };
    project?: {
      key?: string;
    };
  };
}

interface TelemetryPayload {
  hostname?: string;
  os?: string;
  arch?: string;
  uptime_seconds?: number;
  cpu_percent?: number;
  memory_used_mb?: number;
  memory_total_mb?: number;
  memory_percent?: number;
  disk_used_gb?: number;
  disk_total_gb?: number;
  disk_percent?: number;
  gpu?: { vendor?: string; name?: string } | null;
  workspace_root?: string;
}

function extractCaller(reqContext: unknown): {
  siteId: string;
  actor: string;
  issueKey: string | null;
  surface: "issuePanel" | "globalPage";
} {
  const ctx = (reqContext ?? {}) as ForgeContextShape;
  const siteId = (ctx.cloudId ?? "").trim();
  const actor = (ctx.accountId ?? "").trim();
  const issueKey = ctx.extension?.issue?.key?.trim() || null;
  const surface = issueKey || ctx.extension?.type === "jira:issuePanel" ? "issuePanel" : "globalPage";

  if (!siteId || !actor) {
    throw new Error("Missing Atlassian cloudId or accountId in Forge invocation context.");
  }
  return { siteId, actor, issueKey, surface };
}

function selectAutoTier(
  message: string,
  hasLocalOllama: boolean,
): "local_fast" | "local_deep" | "cloud_fast" | "cloud_heavy" {
  const cleaned = message.trim();
  if (
    /\b(architect|architecture|design|migrate|migration|security audit|incident postmortem|confluence|runbook|multi-step|refactor|diagnos[ei]|root cause|code|código|codigo|firmware|m5core|ota|patch|parche|diff|generat[ei]|genera|write|escrib[ei]|update|actualiz[ae]|modif[iy]|modifica|cambia|edit|edita|fix|arregla|implement|implementa|compile|compila|flash|reflashea)\b/i.test(
      cleaned,
    ) ||
    cleaned.length > 600
  ) {
    return "cloud_heavy";
  }
  if (
    /\b(check|inspect|read|list|logs?|status|telemetry|disk|memory|cpu|gpu|git|files?|workspace|docker|service|diagnostic)\b/i.test(
      cleaned,
    )
  ) {
    return hasLocalOllama ? "local_deep" : "cloud_heavy";
  }
  if (!hasLocalOllama) {
    return "cloud_fast";
  }
  if (cleaned.length <= 80) {
    return "local_fast";
  }
  return "cloud_fast";
}

function formatTelemetryLines(tel: TelemetryPayload | null): string[] {
  if (!tel || !tel.hostname) {
    return [];
  }
  const lines = [
    `Host: ${tel.hostname} (${tel.os ?? "unknown"} · ${tel.arch ?? "unknown"})`,
    `CPU: ${tel.cpu_percent ?? "n/a"}% | Uptime: ${
      typeof tel.uptime_seconds === "number" ? `${Math.floor(tel.uptime_seconds / 3600)}h` : "n/a"
    }`,
    `Memory: ${tel.memory_used_mb ?? "n/a"} / ${tel.memory_total_mb ?? "n/a"} MB (${tel.memory_percent ?? "n/a"}%)`,
    `Disk: ${tel.disk_used_gb ?? "n/a"} / ${tel.disk_total_gb ?? "n/a"} GB (${tel.disk_percent ?? "n/a"}%)`,
  ];
  if (tel.gpu?.name) {
    lines.push(`GPU: ${tel.gpu.name} (${tel.gpu.vendor ?? "gpu"})`);
  }
  if (tel.workspace_root) {
    lines.push(`Workspace root: ${tel.workspace_root}`);
  }
  return lines;
}

async function fetchLiveNodeTelemetry(siteId: string, actor: string, nodeId?: string): Promise<TelemetryPayload | null> {
  if (!nodeId) {
    return null;
  }
  const resp = await callRelayApi<{ data?: TelemetryPayload } & TelemetryPayload>({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/telemetry",
    },
  });
  if (!resp.ok || !resp.data) {
    return null;
  }
  return resp.data.data ?? resp.data;
}

/** The kiosk service line for the model, or null when the node did not report it. */
async function fetchKioskLine(siteId: string, actor: string, nodeId?: string): Promise<string | null> {
  if (!nodeId) return null;
  const resp = await callRelayApi<{ state?: string; mode?: string }>({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
    siteId,
    actor,
    body: { method: "GET", path: "/api/demo/kiosk/status" },
  });
  return resp.ok && resp.data?.state ? `Kiosk service: ${resp.data.state} (mode ${resp.data.mode ?? "unknown"})` : null;
}

const resolver = new Resolver();

resolver.define("getContext", async (req) => {
  const { siteId, actor, issueKey, surface } = extractCaller(req.context);
  const [issue, recentIssues] = await Promise.all([
    issueKey ? getJiraIssueContext(issueKey) : Promise.resolve(null),
    listRecentJiraIssues(15),
  ]);
  return {
    ok: true,
    data: {
      site_id: siteId,
      actor,
      surface,
      issue,
      recent_issues: recentIssues,
    },
  };
});

resolver.define("listNodes", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  return callRelayApi({
    method: "GET",
    path: "/api/v1/nodes",
    siteId,
    actor,
  });
});

resolver.define("startPairing", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_name?: string };
  const res = await callRelayApi({
    method: "POST",
    path: "/api/v1/nodes/pair/start",
    siteId,
    actor,
    body: {
      node_name: typeof payload.node_name === "string" ? payload.node_name : "edge-node",
    },
  });
  if (res.ok) {
    await appendAuditStore({
      siteId,
      actor,
      eventType: "node.pairing_started",
      status: "ok",
      detail: { node_name: payload.node_name ?? "edge-node" },
    });
  }
  return res;
});

resolver.define("getNodeTelemetry", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/telemetry",
    },
  });
});

resolver.define("getKioskStatus", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/demo/kiosk/status",
    },
  });
});

resolver.define("recoverKiosk", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string; selected_issue_key?: string };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }

  const res = await callRelayApi<{ state?: string; mode?: string; recovered_from?: string }>({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "POST",
      path: "/api/demo/kiosk/recover",
      payload: {},
    },
  });

  // The node answers 200 even when the process did not start, so its state decides.
  if (res.ok && res.data?.state !== "running") {
    return {
      ok: false,
      error: { code: "KIOSK_NOT_RUNNING", message: "The node could not start the kiosk service. The work item stays open." },
    };
  }

  if (res.ok) {
    const targetIssue = payload.selected_issue_key?.trim() || issueKey;
    if (targetIssue) {
      await transitionJiraIssue(targetIssue, "done");
    }
    await appendAuditStore({
      siteId,
      actor,
      eventType: "kiosk.recovered",
      status: "ok",
      issueKey: targetIssue,
      detail: {
        node_id: payload.node_id,
        result: res.data ?? null,
      },
    });
  }

  return res;
});

resolver.define("injectKioskFault", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    node_id?: string;
    mode?: string;
    selected_issue_key?: string;
  };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  const mode =
    payload.mode === "bad_config" || payload.mode === "connectivity"
      ? payload.mode
      : "service_stopped";

  const res = await callRelayApi<{
    data?: { state?: string; mode?: string };
  }>({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "POST",
      path: "/api/demo/kiosk/fault",
      payload: { mode },
    },
  });

  if (res.ok) {
    await appendAuditStore({
      siteId,
      actor,
      eventType: "kiosk.fault_injected",
      status: "ok",
      issueKey: payload.selected_issue_key?.trim() || issueKey,
      detail: { node_id: payload.node_id, mode, result: res.data ?? null },
    });
  }

  return res;
});

resolver.define("getOllamaModels", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/ollama/models",
    },
  });
});

resolver.define("listNodeWorkspace", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string; path?: string };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  const dir = typeof payload.path === "string" && payload.path.trim() ? payload.path.trim() : ".";
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: `/api/workspace/list?path=${encodeURIComponent(dir)}`,
    },
  });
});

resolver.define("readNodeFile", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string; path?: string };
  if (!payload.node_id || !payload.path) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id and path are required." } };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: `/api/workspace/file?path=${encodeURIComponent(payload.path)}`,
    },
  });
});

resolver.define("getM5CoreOtaStatus", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/ota/m5core/status",
    },
  });
});

resolver.define("analyzeEdgeCode", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    node_id?: string;
    selected_issue_key?: string;
    prompt?: string;
    target_host?: string;
    queue_approval?: boolean;
  };
  if (!payload.node_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id is required." } };
  }
  const nodeId = payload.node_id;
  const targetIssueKey = payload.selected_issue_key?.trim() || issueKey;
  if (targetIssueKey) {
    await transitionJiraIssue(targetIssueKey, "indeterminate");
  }
  const issue = targetIssueKey ? await getJiraIssueContext(targetIssueKey) : null;
  const runbooks = await searchConfluenceRunbooks(
    issue?.summary || payload.prompt || "firmware ota",
  );

  type EdgeAnalysis = {
      decision?: string;
      needs_approval?: boolean;
      proposed_action?: {
        action_type?: string;
        rel_path?: string;
        instruction?: string;
        target_host?: string;
        summary?: string;
      } | null;
  };
  const res = await callRelayApi<EdgeAnalysis>({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "POST",
      path: "/api/agent/analyze",
      payload: {
        issue_key: targetIssueKey,
        summary: issue?.summary ?? "",
        description: issue?.descriptionText ?? "",
        user_prompt: payload.prompt ?? "",
        runbooks: runbooks.slice(0, 4),
        target_host: payload.target_host ?? null,
        preview_codegen: true,
      },
    },
  });

  // Optionally queue ONE atomic HITL approval covering patch -> build -> wireless OTA.
  const analysis = res.data;
  let queuedApproval: unknown = null;
  if (
    res.ok &&
    payload.queue_approval !== false &&
    analysis?.needs_approval &&
    analysis.proposed_action?.action_type
  ) {
    const prop = analysis.proposed_action;
    const actionType = String(prop.action_type);
    const explicitSummary =
      actionType === "firmware_ota"
        ? `${prop.summary ?? "Update M5Core firmware"} — [Single approval: apply patch to ${prop.rel_path ?? "firmware"} → build PlatformIO (env=ota, auto-rollback on error) → flash via wireless OTA to ${prop.target_host ?? "the configured device"}]`
        : prop.summary ?? `Execute ${actionType} on edge node`;
    queuedApproval = await createApprovalStore({
      siteId,
      nodeId,
      issueKey: targetIssueKey,
      actionType,
      command: JSON.stringify({
        action_type: actionType,
        rel_path: prop.rel_path ?? null,
        instruction: prop.instruction ?? null,
        target_host: prop.target_host ?? null,
      }),
      summary: explicitSummary,
      requestedBy: actor,
    });
    await appendAuditStore({
      siteId,
      nodeId,
      issueKey: targetIssueKey,
      actor,
      eventType: "agent.decision_queued",
      status: "pending",
      detail: { decision: analysis.decision, action_type: actionType },
    });
  }

  return res.ok
    ? { ok: true, data: { analysis, queued_approval: queuedApproval } }
    : res;
});

resolver.define("runReadonlyDiagnostic", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { node_id?: string; command?: string };
  if (!payload.node_id || !payload.command) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "node_id and command are required." } };
  }
  const res = await callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(payload.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "POST",
      path: "/api/actions/execute",
      payload: {
        action_type: "readonly",
        command: payload.command,
        approved: false,
      },
    },
  });
  await appendAuditStore({
    siteId,
    nodeId: payload.node_id,
    issueKey,
    actor,
    eventType: "node.diagnostic",
    status: res.ok ? "ok" : "error",
    detail: { command: payload.command.slice(0, 120) },
  });
  return res;
});

// ---------------- Forge Storage Chats ----------------

resolver.define("listChats", async (req) => {
  const { siteId } = extractCaller(req.context);
  const chats = await listChatsStore(siteId);
  return { ok: true, data: { chats } };
});

resolver.define("createChat", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { title?: string; node_id?: string; selected_issue_key?: string };
  const chat = await createChatStore({
    siteId,
    actor,
    title: payload.title ?? "Operator Session",
    nodeId: payload.node_id ?? null,
    issueKey: payload.selected_issue_key ?? issueKey,
  });
  return { ok: true, data: { chat } };
});

resolver.define("deleteChat", async (req) => {
  const { siteId } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { chat_id?: string };
  if (!payload.chat_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "chat_id is required." } };
  }
  const deleted = await deleteChatStore(siteId, payload.chat_id);
  return { ok: deleted, data: { deleted, chat_id: payload.chat_id } };
});

resolver.define("getChatMessages", async (req) => {
  const { siteId } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { chat_id?: string };
  if (!payload.chat_id) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "chat_id is required." } };
  }
  const messages = await listMessagesStore(siteId, payload.chat_id);
  return { ok: true, data: { messages } };
});

/** A second model call that starts later than this could outlive the 25 s limit of a resolver. */
const SECOND_REPLY_CUTOFF_MS = 13_000;

async function executeChatPipeline(params: {
  siteId: string;
  actor: string;
  issueKey: string | null;
  chatId?: string;
  nodeId?: string;
  userMessage: string;
  requestedTier: string;
  explicitModel?: string;
  includeAtlassianContext: boolean;
  hasLocalOllama: boolean;
  /** What the operator sees and history keeps, when the model gets a longer instruction. */
  displayMessage?: string;
}) {
  const startedAt = Date.now();
  const shownMessage = params.displayMessage ?? params.userMessage;
  let chatId = (params.chatId ?? "").trim();
  if (!chatId) {
    const createdChat = await createChatStore({
      siteId: params.siteId,
      actor: params.actor,
      title: shownMessage.slice(0, 52),
      nodeId: params.nodeId ?? null,
      issueKey: params.issueKey,
    });
    chatId = createdChat.chat_id;
  }

  const existingMsgs = await listMessagesStore(params.siteId, chatId);
  const priorHistory = existingMsgs
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-10)
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

  await appendMessageStore({
    siteId: params.siteId,
    chatId,
    role: "user",
    content: shownMessage,
    updateTitle: priorHistory.length === 0 ? shownMessage.slice(0, 52) : undefined,
  });

  const contextLines: string[] = [];
  if (params.includeAtlassianContext) {
    const issue = params.issueKey ? await getJiraIssueContext(params.issueKey) : null;
    if (issue) {
      contextLines.push(
        `Active Jira Issue: ${issue.key} [${issue.issueType} · ${issue.status}] - ${issue.summary}` +
          (issue.descriptionText ? `\nDescription: ${issue.descriptionText}` : ""),
      );
    }
    const runbooks = await searchConfluenceRunbooks(issue?.summary || params.userMessage);
    if (runbooks.length > 0) {
      contextLines.push(
        "Related Confluence runbooks:\n" +
          runbooks.map((rb) => `- [${rb.spaceKey}] ${rb.title}: ${rb.excerpt}`).join("\n"),
      );
    }
  }

  const [liveTel, kioskLine] = await Promise.all([
    fetchLiveNodeTelemetry(params.siteId, params.actor, params.nodeId),
    fetchKioskLine(params.siteId, params.actor, params.nodeId),
  ]);
  const telLines = formatTelemetryLines(liveTel);
  if (kioskLine) telLines.push(kioskLine);
  if (telLines.length > 0) {
    contextLines.push("Live Edge Board Telemetry:\n" + telLines.join("\n"));
  }

  const systemContext = contextLines.join("\n\n");

  const tierRaw = params.requestedTier.trim().toLowerCase();
  let effectiveTier: "local_fast" | "local_deep" | "cloud_fast" | "cloud_heavy" =
    tierRaw === "local_fast" ||
    tierRaw === "local_deep" ||
    tierRaw === "cloud_fast" ||
    tierRaw === "cloud_heavy"
      ? tierRaw
      : selectAutoTier(params.userMessage, params.hasLocalOllama);

  // Remap local tiers immediately when no node or no local Ollama models exist (Docker/headless)
  if (effectiveTier.startsWith("local") && (!params.nodeId || !params.hasLocalOllama)) {
    effectiveTier = effectiveTier === "local_deep" ? "cloud_heavy" : "cloud_fast";
  }

  let assistantText = "";
  let modelUsed = "";
  let latencyMs = 0;
  let toolSteps: Array<Record<string, unknown>> = [];
  let proposedApprovals: Array<{ action_type: string; command: string; summary: string }> = [];

  if (effectiveTier.startsWith("local") && params.nodeId && params.hasLocalOllama) {
    const localResp = await callRelayApi<{
      data?: {
        reply: string;
        route_tier: string;
        model: string;
        latency_ms: number;
        tool_steps: Array<Record<string, unknown>>;
        proposed_approvals: Array<{ action_type: string; command: string; summary: string }>;
      };
      reply?: string;
      route_tier?: string;
      model?: string;
      latency_ms?: number;
      tool_steps?: Array<Record<string, unknown>>;
      proposed_approvals?: Array<{ action_type: string; command: string; summary: string }>;
    }>({
      method: "POST",
      path: `/api/v1/nodes/${encodeURIComponent(params.nodeId)}/proxy`,
      siteId: params.siteId,
      actor: params.actor,
      body: {
        method: "POST",
        path: "/api/chat/turn",
        payload: {
          message: params.userMessage,
          history: priorHistory,
          system_context: systemContext,
          route_tier: effectiveTier,
          model: params.explicitModel || null,
        },
      },
    });

    if (localResp.ok && localResp.data) {
      const inner = localResp.data.data ?? localResp.data;
      assistantText = inner.reply ?? "";
      modelUsed = inner.model ?? "ollama";
      latencyMs = inner.latency_ms ?? 0;
      toolSteps = inner.tool_steps ?? [];
      proposedApprovals = inner.proposed_approvals ?? [];
    } else if (tierRaw === "auto") {
      effectiveTier = "cloud_fast";
    } else {
      return localResp;
    }
  }

  if (!assistantText) {
    const cloudSys = [
      "You are ADesk Edge Operator connecting Atlassian Jira/Confluence context with paired edge hardware.",
      "Always ground every answer in the observed telemetry, Jira issue details, and Confluence runbooks below. Never invent numbers or placeholders.",
      "Format replies in clean Markdown: short ## headings, bullet lists for findings, **bold** for key metrics, and fenced code only for real command/log output. Avoid walls of prose and avoid decorative ASCII.",
      params.nodeId
        ? "If you need live workspace or shell checks, emit fenced blocks: ```list\n.\n``` for a folder, ```read\npath\n``` for a file, or ```run\ndf -h\n``` for a read-only command. The node runs them after your reply and you then see the real output, so never write or guess the output of a command or file yourself. The kiosk service state is already in the telemetry below. For mutating actions, emit ```run\n<cmd>\n``` so an HITL approval is queued. Put tool fences before your summary, not inside headings."
        : "No edge node is currently selected.",
      systemContext,
    ]
      .filter(Boolean)
      .join("\n\n");

    const turn: Array<{ role: "user" | "assistant"; content: string }> = [
      ...priorHistory,
      { role: "user", content: params.userMessage },
    ];
    const askCloud = (messages: typeof turn) =>
      callRelayApi<{ content: string; route_tier: string; model: string; latency_ms: number }>({
        method: "POST",
        path: "/api/v1/ai/complete",
        siteId: params.siteId,
        actor: params.actor,
        body: {
          tier: effectiveTier === "cloud_heavy" ? "cloud_heavy" : "cloud_fast",
          system: cloudSys,
          messages,
          // Forge stops a resolver at 25 s; a longer reply would be lost.
          max_tokens: 900,
        },
      });
    const aiResp = await askCloud(turn);

    if (!aiResp.ok || !aiResp.data?.content) {
      return aiResp;
    }
    assistantText = aiResp.data.content;
    modelUsed = aiResp.data.model;
    latencyMs = aiResp.data.latency_ms;

    if (params.nodeId && /```(run|read|list|patch|deploy)\s*\n/i.test(assistantText)) {
      const toolRes = await callRelayApi<{
        data?: {
          tool_steps?: Array<Record<string, unknown>>;
          proposed_approvals?: Array<{ action_type: string; command: string; summary: string }>;
        };
        tool_steps?: Array<Record<string, unknown>>;
        proposed_approvals?: Array<{ action_type: string; command: string; summary: string }>;
      }>({
        method: "POST",
        path: `/api/v1/nodes/${encodeURIComponent(params.nodeId)}/proxy`,
        siteId: params.siteId,
        actor: params.actor,
        body: {
          method: "POST",
          path: "/api/tools/parse-and-run",
          payload: { text: assistantText },
        },
      });
      if (toolRes.ok && toolRes.data) {
        const inner = toolRes.data.data ?? toolRes.data;
        toolSteps = inner.tool_steps ?? [];
        proposedApprovals = inner.proposed_approvals ?? [];
      }

      // The node reports its kiosk directly, so asking an init system for it needs no approval.
      if (kioskLine) {
        toolSteps = toolSteps.map((step) =>
          isKioskStatusCommand(step.target) ? { ...step, target: "kiosk status", status: "ok", output: kioskLine } : step,
        );
        proposedApprovals = proposedApprovals.filter((proposal) => !isKioskStatusCommand(proposal.command));
      }

      // The first reply was written before the node ran anything, so it cannot report results.
      const observed = toolSteps.filter((step) => step.status === "ok" || step.status === "error");
      if (!toolRes.ok || observed.length > 0) {
        const outputs = observed
          .map((step) => `- [${step.tool} ${step.target}] (${step.status}): ${String(step.output ?? "").slice(0, 800)}`)
          .join("\n");
        const summary =
          observed.length > 0 && Date.now() - startedAt < SECOND_REPLY_CUTOFF_MS
            ? await askCloud([
                ...turn,
                { role: "assistant", content: assistantText },
                {
                  role: "user",
                  content:
                    `Observed tool outputs from the edge node:\n${outputs}\n\n` +
                    "Answer my request again in the same format, using only these outputs and the live telemetry. " +
                    "Discard anything in your previous reply that they do not show. If a check failed, say that it failed. " +
                    "A command that is not listed here has not run: it waits for approval. Do not emit fenced blocks.",
                },
              ])
            : null;
        const finalText = summary?.ok
          ? (summary.data?.content ?? "").replace(/```(run|read|list|patch|deploy)\s*\n[\s\S]*?(```|$)/gi, "").trim()
          : "";
        assistantText =
          finalText ||
          (observed.length > 0
            ? "The node ran the checks below. Read their output directly: no summary is available."
            : "The node did not answer the checks this reply needs, so no findings are available. Try again in a moment.");
        latencyMs += summary?.data?.latency_ms ?? 0;
      }
    }
  }

  const queuedApprovals: unknown[] = [];
  if (params.nodeId && proposedApprovals.length > 0) {
    toolSteps = toolSteps.map((step) =>
      isKioskServiceCommand(step.target) ? { ...step, target: "recover_kiosk" } : step,
    );
    const pending = (await listApprovalsStore(params.siteId, params.issueKey)).filter(
      (a) => a.status === "pending" && a.node_id === params.nodeId && a.issue_key === params.issueKey,
    );
    for (const proposal of proposedApprovals.map(asKioskRecovery)) {
      const waiting = pending.find(
        (a) =>
          a.action_type === proposal.action_type &&
          (a.action_type === "recover_kiosk" || a.command === proposal.command),
      );
      if (waiting) {
        queuedApprovals.push(waiting);
        continue;
      }
      const createdApr = await createApprovalStore({
        siteId: params.siteId,
        nodeId: params.nodeId,
        issueKey: params.issueKey,
        actionType: proposal.action_type,
        command: proposal.command,
        summary: proposal.summary,
        requestedBy: params.actor,
      });
      queuedApprovals.push(createdApr);
      pending.push(createdApr);
      await appendAuditStore({
        siteId: params.siteId,
        nodeId: params.nodeId,
        issueKey: params.issueKey,
        actor: params.actor,
        eventType: "approval.requested",
        status: "pending",
        detail: { approval_id: createdApr.approval_id, action_type: createdApr.action_type },
      });
    }
  }

  const savedAssistant = await appendMessageStore({
    siteId: params.siteId,
    chatId,
    role: "assistant",
    content: assistantText,
    routeTier: effectiveTier,
    modelUsed,
    latencyMs,
    toolSteps,
  });

  return {
    ok: true,
    data: {
      chat_id: chatId,
      assistant_message: savedAssistant,
      queued_approvals: queuedApprovals,
    },
  };
}

/** Models ask for the kiosk restart through an init system, or by the name of the action. Neither is a command on the node. */
function isKioskServiceCommand(command: unknown): boolean {
  return (
    typeof command === "string" &&
    /^(sudo\s+)?(systemctl\s+(re)?start\s+kiosk(\.service)?|service\s+kiosk\s+(re)?start|recover[\s_-]kiosk)$/i.test(command.trim())
  );
}

function isKioskStatusCommand(command: unknown): boolean {
  return (
    typeof command === "string" &&
    /^(sudo\s+)?(systemctl\s+(status|is-active)\s+kiosk(\.service)?|service\s+kiosk\s+status)$/i.test(command.trim())
  );
}

/** Queues the node's own kiosk recovery instead, so the operator approves the action that will run. */
function asKioskRecovery<T extends { action_type: string; command: string; summary: string }>(proposal: T): T {
  if (!isKioskServiceCommand(proposal.command)) return proposal;
  return {
    ...proposal,
    action_type: "recover_kiosk",
    command: JSON.stringify({ action_type: "recover_kiosk" }),
    summary: "Restart the stopped kiosk service on this node",
  };
}

resolver.define("sendChatMessage", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    chat_id?: string;
    node_id?: string;
    selected_issue_key?: string;
    message?: string;
    tier?: string;
    model?: string;
    include_atlassian_context?: boolean;
    has_local_ollama?: boolean;
  };

  const userMessage = (payload.message ?? "").trim();
  if (!userMessage) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "message is required." } };
  }

  return executeChatPipeline({
    siteId,
    actor,
    issueKey: payload.selected_issue_key?.trim() || issueKey,
    chatId: payload.chat_id,
    nodeId: payload.node_id,
    userMessage,
    requestedTier: payload.tier ?? "auto",
    explicitModel: payload.model,
    includeAtlassianContext: payload.include_atlassian_context !== false,
    hasLocalOllama: payload.has_local_ollama === true,
  });
});

resolver.define("runGuidedDiagnosis", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    chat_id?: string;
    node_id?: string;
    selected_issue_key?: string;
    has_local_ollama?: boolean;
  };
  const targetIssueKey = payload.selected_issue_key?.trim() || issueKey;
  if (!targetIssueKey) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "A Jira issue must be selected to diagnose." } };
  }
  await transitionJiraIssue(targetIssueKey, "indeterminate");

  const prompt = `You are EdgeOps writing an incident brief for ${targetIssueKey}.

Use live board telemetry, kiosk/service state, workspace signals, and matching Confluence runbooks.

Reply in compact Markdown ONLY with:
## Situation
## Evidence
## Root cause
## Proposed remediation
## Authorization gate
Rules: real numbers only, no filler, no fake confidence. If a firmware change is requested, explicitly state that approving once runs the full atomic chain (patch → PlatformIO build with auto-rollback → wireless OTA flash). If kiosk/service is stopped, propose Recover Kiosk as the single gated action, requested with exactly one \`\`\`run fence that contains only: systemctl start kiosk`;
  return executeChatPipeline({
    siteId,
    actor,
    issueKey: targetIssueKey,
    chatId: payload.chat_id,
    nodeId: payload.node_id,
    userMessage: prompt,
    displayMessage: `Diagnose ${targetIssueKey} with live board telemetry and Confluence runbooks.`,
    requestedTier: "cloud_heavy",
    includeAtlassianContext: true,
    hasLocalOllama: payload.has_local_ollama === true,
  });
});

resolver.define("postDiagnosticToJira", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    node_id?: string;
    node_name?: string;
    selected_issue_key?: string;
    diagnostic_text?: string;
  };
  const targetIssueKey = payload.selected_issue_key?.trim() || issueKey;
  if (!targetIssueKey) {
    return { ok: false, error: { code: "VALIDATION_ERROR", message: "No Jira issue selected." } };
  }

  const [issue, liveTel] = await Promise.all([
    getJiraIssueContext(targetIssueKey),
    fetchLiveNodeTelemetry(siteId, actor, payload.node_id),
  ]);
  const runbooks = await searchConfluenceRunbooks(issue?.summary || "runbook");
  const telemetrySummary = formatTelemetryLines(liveTel);

  const ok = await postStructuredDiagnosticComment(targetIssueKey, {
    nodeName: payload.node_name || liveTel?.hostname || "edge-node",
    telemetrySummary,
    diagnosticText: payload.diagnostic_text || "Live board telemetry snapshot attached.",
    runbooks,
  });

  if (!ok) {
    return {
      ok: false,
      error: { code: "JIRA_COMMENT_FAILED", message: `Unable to post comment to ${targetIssueKey}.` },
    };
  }

  await appendAuditStore({
    siteId,
    nodeId: payload.node_id ?? null,
    issueKey: targetIssueKey,
    actor,
    eventType: "jira.evidence_posted",
    status: "ok",
    detail: { node_name: payload.node_name ?? "edge-node" },
  });

  return { ok: true, data: { issue_key: targetIssueKey, posted: true } };
});

// ---------------- Forge Storage HITL Approvals & Audit ----------------

resolver.define("listApprovals", async (req) => {
  const { siteId, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { scope?: string; selected_issue_key?: string };
  const targetKey = payload.scope === "all" ? null : payload.selected_issue_key?.trim() || issueKey;
  const approvals = await listApprovalsStore(siteId, targetKey);
  return { ok: true, data: { approvals } };
});

resolver.define("createApproval", async (req) => {
  const { siteId, actor, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    node_id?: string;
    issue_key?: string;
    selected_issue_key?: string;
    action_type?: string;
    command?: string;
    summary?: string;
  };
  if (!payload.node_id || !payload.command || !payload.summary) {
    return {
      ok: false,
      error: { code: "VALIDATION_ERROR", message: "node_id, command, and summary are required." },
    };
  }
  const targetIssueKey = payload.issue_key ?? payload.selected_issue_key ?? issueKey;
  const approval = await createApprovalStore({
    siteId,
    nodeId: payload.node_id,
    issueKey: targetIssueKey,
    actionType: payload.action_type ?? "shell",
    command: payload.command,
    summary: payload.summary,
    requestedBy: actor,
  });
  await appendAuditStore({
    siteId,
    nodeId: payload.node_id,
    issueKey: targetIssueKey,
    actor,
    eventType: "approval.requested",
    status: "pending",
    detail: { approval_id: approval.approval_id, action_type: approval.action_type },
  });
  return { ok: true, data: { approval } };
});

/** What an approval does, without the JSON that carries an agent decision. */
export function approvalLabel(approval: { action_type: string; command: string; summary: string }): string {
  return approval.command.trim().startsWith("{") ? approval.summary : `\`${approval.command}\``;
}

/** The part of an execution result that a person reads in a Jira comment. */
export function executionNote(data: unknown): string {
  const outer = (data ?? {}) as Record<string, unknown>;
  const inner = (outer.result && typeof outer.result === "object" ? outer.result : outer) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const lines: string[] = [];
  if (typeof inner.exit_code === "number") lines.push(`Exit code: **${inner.exit_code}**`);
  if (text(inner.state)) lines.push(`Service state: **${text(inner.state)}**`);
  if (text(inner.message)) lines.push(text(inner.message));
  const output = [text(inner.stdout), text(inner.stderr)].filter(Boolean).join("\n").slice(0, 400);
  if (output) lines.push(`\`\`\`\n${output}\n\`\`\``);
  return lines.join("\n");
}

/** A 200 from the node only says that it answered: the command or action itself must have worked. */
export function executionSucceeded(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const { ok, exit_code: exitCode } = data as { ok?: unknown; exit_code?: unknown };
  if (typeof exitCode === "number" && exitCode !== 0) return false;
  return ok !== false;
}

resolver.define("decideApproval", async (req) => {
  const { siteId, actor } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as {
    approval_id?: string;
    decision?: "approve" | "reject";
    reason?: string;
  };
  if (!payload.approval_id || (payload.decision !== "approve" && payload.decision !== "reject")) {
    return {
      ok: false,
      error: { code: "VALIDATION_ERROR", message: "approval_id and decision ('approve'|'reject') are required." },
    };
  }

  const approval = await getApprovalStore(siteId, payload.approval_id);
  if (!approval) {
    return { ok: false, error: { code: "NOT_FOUND", message: "Approval request not found." } };
  }
  if (approval.status !== "pending") {
    return { ok: false, error: { code: "INVALID_STATE", message: `Approval is already ${approval.status}.` } };
  }

  const reason = (payload.reason ?? "").trim().slice(0, 512) || null;
  approval.decided_by = actor;
  approval.decision_reason = reason;

  if (payload.decision === "reject") {
    approval.status = "rejected";
    await updateApprovalStore(siteId, approval);
    await appendAuditStore({
      siteId,
      nodeId: approval.node_id,
      issueKey: approval.issue_key,
      actor,
      eventType: "approval.rejected",
      status: "rejected",
      detail: { approval_id: approval.approval_id, reason },
    });
    if (approval.issue_key) {
      await postJiraAuditComment(
        approval.issue_key,
        `**ADesk approval rejected:** ${approvalLabel(approval)}\nNode ${approval.node_id} · ${approval.approval_id}`,
      );
    }
    return { ok: true, data: { approval } };
  }

  approval.status = "approved";
  await updateApprovalStore(siteId, approval);

  // Dispatch approved execution over the Cloudflare WebSocket tunnel to the edge node.
  // Single human approval executes the entire atomic pipeline (e.g. patch -> PlatformIO build -> wireless OTA).
  const isAgentDecision =
    approval.action_type === "firmware_ota" ||
    approval.action_type === "firmware_codegen" ||
    approval.action_type === "firmware_rollback" ||
    approval.action_type === "recover_kiosk";

  let proxyPath = "/api/actions/execute";
  let proxyPayload: Record<string, unknown> = {
    action_type: approval.action_type,
    command: approval.command,
    approved: true,
    approval_id: approval.approval_id,
  };

  if (isAgentDecision) {
    let parsedCmd: Record<string, unknown> = {};
    try {
      const candidate = JSON.parse(approval.command);
      if (candidate && typeof candidate === "object") {
        parsedCmd = candidate as Record<string, unknown>;
      }
    } catch {
      // Non-JSON command falls back to empty fields
    }
    proxyPath = "/api/agent/execute-decision";
    proxyPayload = {
      action_type: approval.action_type,
      approved: true,
      approval_id: approval.approval_id,
      rel_path: typeof parsedCmd.rel_path === "string" ? parsedCmd.rel_path : null,
      instruction: typeof parsedCmd.instruction === "string" ? parsedCmd.instruction : null,
      target_host: typeof parsedCmd.target_host === "string" ? parsedCmd.target_host : null,
    };
  }

  const execResp = await callRelayApi<unknown>({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(approval.node_id)}/proxy`,
    siteId,
    actor,
    body: {
      method: "POST",
      path: proxyPath,
      payload: proxyPayload,
    },
  });

  approval.status = execResp.ok && executionSucceeded(execResp.data) ? "executed" : "failed";
  approval.execution_output = JSON.stringify(execResp.data ?? execResp.error ?? {}).slice(0, 12000);
  await updateApprovalStore(siteId, approval);

  await appendAuditStore({
    siteId,
    nodeId: approval.node_id,
    issueKey: approval.issue_key,
    actor,
    eventType: "approval.executed",
    status: approval.status,
    detail: { approval_id: approval.approval_id, command: approval.command.slice(0, 120) },
  });

  if (approval.issue_key) {
    await postJiraAuditComment(
      approval.issue_key,
      `**ADesk approval ${approval.status}:** ${approvalLabel(approval)}\n${executionNote(execResp.data ?? execResp.error)}\nNode ${approval.node_id} · ${approval.approval_id}`,
    );
    if (approval.status === "executed") {
      await transitionJiraIssue(approval.issue_key, "done");
    }
  }

  return { ok: true, data: { approval } };
});

resolver.define("listAudit", async (req) => {
  const { siteId, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { scope?: string; selected_issue_key?: string; limit?: number };
  const targetKey = payload.scope === "all" ? null : payload.selected_issue_key?.trim() || issueKey;
  const events = await listAuditStore(siteId, targetKey, payload.limit ?? 50);
  return { ok: true, data: { events } };
});

resolver.define("getConnectedContext", async (req) => {
  const { issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { query?: string; issue_key?: string; selected_issue_key?: string };
  const targetKey = payload.issue_key ?? payload.selected_issue_key ?? issueKey ?? "";
  const issue = targetKey ? await getJiraIssueContext(targetKey) : null;
  const searchQuery = payload.query?.trim() || issue?.summary || "runbook deployment";
  const runbooks = await searchConfluenceRunbooks(searchQuery);
  return {
    ok: true,
    data: {
      issue,
      runbooks,
    },
  };
});

resolver.define("getTeamworkGraph", async (req) => {
  const { siteId, issueKey } = extractCaller(req.context);
  const payload = (req.payload ?? {}) as { issue_key?: string; selected_issue_key?: string };
  const targetKey = payload.issue_key ?? payload.selected_issue_key ?? issueKey ?? null;
  const graph = await getTeamworkGraphContext(siteId, targetKey);
  return {
    ok: true,
    data: graph,
  };
});

export const resolverHandler = resolver.getDefinitions();
