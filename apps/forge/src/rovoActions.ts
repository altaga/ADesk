import { getAppContext, __getRuntime } from "@forge/api";
import {
  assignJiraIssue,
  findAssignableAccount,
  getJiraIssueContext,
  getTeamworkGraphContext,
  postJiraAuditComment,
  searchConfluenceRunbooks,
} from "./atlassianContext";
import { callRelayApi } from "./bridge";
import { appendAuditStore, createApprovalStore } from "./store";

interface RovoPayload {
  nodeId?: string;
  path?: string;
  dir?: string;
  command?: string;
  issueKey?: string;
  query?: string;
  prompt?: string;
  targetHost?: string;
  actionType?: string;
  summary?: string;
  target?: string;
  reason?: string;
  context?: {
    cloudId?: string;
    accountId?: string;
    jira?: { issueKey?: string };
  };
}

interface ForgeInvokeContext {
  cloudId?: string;
  accountId?: string;
  actorAccountId?: string;
  installContext?: string;
  principal?: { accountId?: string };
  installation?: { contexts?: Array<{ cloudId?: string }> };
}

function extractUuid(text: string): string {
  const match = text.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  return match ? match[1] : "";
}

/**
 * Rovo List/Board views often omit payload.context.cloudId.
 * Fail-closed only after exhausting Forge runtime installation context.
 */
function resolveSiteId(payload: RovoPayload, contextArg: unknown): string {
  const ctx = (contextArg ?? {}) as ForgeInvokeContext;
  const payloadCtx = payload.context ?? {};

  const direct = (ctx.cloudId ?? "").trim();
  if (direct) return direct;

  if (ctx.installContext?.trim()) {
    const fromInstall = extractUuid(ctx.installContext);
    if (fromInstall) return fromInstall;
  }

  const fromCtxInstall = (ctx.installation?.contexts ?? [])
    .map((c) => (c.cloudId ?? "").trim())
    .find(Boolean);
  if (fromCtxInstall) return fromCtxInstall;

  try {
    const app = getAppContext();
    const fromApp = (app.installation?.contexts ?? [])
      .map((c) => (c.cloudId ?? "").trim())
      .find(Boolean);
    if (fromApp) return fromApp;
  } catch {
    // continue to runtime ARI
  }

  try {
    const runtime = __getRuntime();
    const fromAri = extractUuid(runtime.contextAri ?? "");
    if (fromAri) return fromAri;
  } catch {
    // continue to the payload
  }

  // Last, because the platform's own context outranks anything inside the action input.
  return (payloadCtx.cloudId ?? "").trim();
}

function getIdentity(payload: RovoPayload, contextArg: unknown): { siteId: string; actor: string } {
  const ctx = (contextArg ?? {}) as ForgeInvokeContext;
  const payloadCtx = payload.context ?? {};
  const siteId = resolveSiteId(payload, contextArg);
  const actor =
    (ctx.accountId ?? "").trim() ||
    (ctx.principal?.accountId ?? "").trim() ||
    (ctx.actorAccountId ?? "").trim() ||
    (payloadCtx.accountId ?? "").trim() ||
    "rovo-agent";

  if (!siteId) {
    throw new Error("Missing cloudId in Rovo action invocation context.");
  }
  return { siteId, actor };
}

async function resolveNodeId(
  siteId: string,
  actor: string,
  nodeRef: string,
): Promise<{ nodeId: string | null; error?: string }> {
  const cleaned = nodeRef.trim();
  if (!cleaned) {
    return { nodeId: null, error: "nodeId is required." };
  }
  if (/^node_[A-Za-z0-9_-]+$/i.test(cleaned)) {
    return { nodeId: cleaned };
  }

  const nodesResp = await callRelayApi<{
    nodes?: Array<{ node_id: string; name: string; connected?: boolean }>;
  }>({
    method: "GET",
    path: "/api/v1/nodes",
    siteId,
    actor,
  });

  const nodes = nodesResp.data?.nodes ?? [];
  const byId = nodes.find((n) => n.node_id === cleaned);
  if (byId) return { nodeId: byId.node_id };

  const byName = nodes.find((n) => n.name.toLowerCase() === cleaned.toLowerCase());
  if (byName) return { nodeId: byName.node_id };

  return {
    nodeId: null,
    error: `No paired node matches "${cleaned}". Call list-nodes first.`,
  };
}

export async function listNodesAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  return callRelayApi({
    method: "GET",
    path: "/api/v1/nodes",
    siteId,
    actor,
  });
}

export async function listNodeWorkspaceAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId) {
    return { ok: false, error: "nodeId is required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }
  const dir = (payload.dir ?? payload.path ?? ".").trim() || ".";
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(resolved.nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: `/api/workspace/list?path=${encodeURIComponent(dir)}`,
    },
  });
}

export async function getNodeTelemetryAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId) {
    return { ok: false, error: "nodeId is required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(resolved.nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/telemetry",
    },
  });
}

export async function readNodeFileAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId || !payload.path) {
    return { ok: false, error: "nodeId and path are required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(resolved.nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: `/api/workspace/file?path=${encodeURIComponent(payload.path)}`,
    },
  });
}

export async function runReadonlyDiagnosticAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId || !payload.command) {
    return { ok: false, error: "nodeId and command are required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(resolved.nodeId)}/proxy`,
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
}

/** Types the edge node can run after an approval; anything else would only fail later. */
const APPROVAL_ACTION_TYPES = new Set([
  "shell",
  "patch",
  "deploy",
  "recover_kiosk",
  "firmware_ota",
  "firmware_codegen",
  "firmware_rollback",
]);

export async function requestNodeApprovalAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId || !payload.command || !payload.summary) {
    return { ok: false, error: "nodeId, command, and summary are required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }
  const actionType = (payload.actionType ?? "shell").trim() || "shell";
  if (!APPROVAL_ACTION_TYPES.has(actionType)) {
    return { ok: false, error: `actionType must be one of: ${[...APPROVAL_ACTION_TYPES].join(", ")}.` };
  }
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey ?? null;
  const approval = await createApprovalStore({
    siteId,
    nodeId: resolved.nodeId,
    issueKey,
    actionType,
    command: payload.command,
    summary: payload.summary,
    requestedBy: actor,
  });
  await appendAuditStore({
    siteId,
    nodeId: resolved.nodeId,
    issueKey,
    actor,
    eventType: "approval.requested.rovo",
    status: "pending",
    detail: { approval_id: approval.approval_id, action_type: approval.action_type },
  });
  return { ok: true, approval };
}

export async function getConnectedContextAction(payload: RovoPayload) {
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey ?? "";
  const issue = issueKey ? await getJiraIssueContext(issueKey) : null;
  const query = payload.query?.trim() || issue?.summary || "runbook";
  const runbooks = await searchConfluenceRunbooks(query);
  return {
    ok: true,
    issue,
    runbooks,
  };
}

export async function getTeamworkGraphAction(payload: RovoPayload, context: unknown) {
  const { siteId } = getIdentity(payload, context);
  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey ?? null;
  const graph = await getTeamworkGraphContext(siteId, issueKey);
  return {
    ok: true,
    graph,
  };
}

export async function analyzeEdgeCodeAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId) {
    return { ok: false, error: "nodeId is required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }

  const issueKey = payload.issueKey ?? payload.context?.jira?.issueKey ?? "";
  const issue = issueKey ? await getJiraIssueContext(issueKey) : null;
  const runbooks = await searchConfluenceRunbooks(
    issue?.summary || payload.prompt || payload.query || "firmware ota",
  );

  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(resolved.nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "POST",
      path: "/api/agent/analyze",
      payload: {
        issue_key: issueKey || null,
        summary: issue?.summary ?? "",
        description: issue?.descriptionText ?? "",
        user_prompt: payload.prompt ?? payload.query ?? "",
        runbooks: runbooks.slice(0, 4),
        target_host: payload.targetHost ?? null,
        preview_codegen: true,
      },
    },
  });
}

export async function getM5CoreOtaStatusAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  if (!payload.nodeId) {
    return { ok: false, error: "nodeId is required." };
  }
  const resolved = await resolveNodeId(siteId, actor, payload.nodeId);
  if (!resolved.nodeId) {
    return { ok: false, error: resolved.error };
  }
  return callRelayApi({
    method: "POST",
    path: `/api/v1/nodes/${encodeURIComponent(resolved.nodeId)}/proxy`,
    siteId,
    actor,
    body: {
      method: "GET",
      path: "/api/ota/m5core/status",
    },
  });
}

export async function assignJiraIssueAction(payload: RovoPayload, context: unknown) {
  const { siteId, actor } = getIdentity(payload, context);
  const issueKey = (payload.issueKey ?? payload.context?.jira?.issueKey ?? "").trim().toUpperCase();
  const target = (payload.target ?? "").trim();
  const reason = (payload.reason ?? "").trim().slice(0, 400);

  if (!issueKey || !target) {
    return { ok: false, error: "issueKey and target are required." };
  }

  const projectKey = issueKey.split("-")[0] ?? "";
  if (!/^[A-Z0-9_]+$/.test(projectKey)) {
    return { ok: false, error: "Invalid issueKey format." };
  }

  const assignee = await findAssignableAccount(projectKey, target);
  if (!assignee) {
    return { ok: false, error: `No assignable Jira user or agent matched '${target}'.` };
  }

  const assigned = await assignJiraIssue(issueKey, assignee.accountId);
  if (!assigned) {
    return { ok: false, error: "Failed to assign Jira issue." };
  }

  const comment = `ADesk Triage assigned ${issueKey} to ${assignee.displayName} (remaining in To Do until work starts).${
    reason ? ` Reason: ${reason}` : ""
  }`;
  await postJiraAuditComment(issueKey, comment);

  await appendAuditStore({
    siteId,
    nodeId: null,
    issueKey,
    actor,
    eventType: "rovo.issue_assigned",
    status: "ok",
    detail: {
      assigned_to: assignee.displayName,
      account_id: assignee.accountId,
      reason: reason || null,
    },
  });

  return {
    ok: true,
    issueKey,
    assignedTo: assignee.displayName,
    accountId: assignee.accountId,
    statusChanged: false,
  };
}
