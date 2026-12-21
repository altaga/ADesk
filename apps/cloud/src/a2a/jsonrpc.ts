/**
 * JSON-RPC 2.0 dispatcher for Jira A2A 1.0 remote agents.
 * Wire methods match @a2a-js/sdk / Atlassian explore-forge-remote-agent:
 *   SendMessage | GetTask | CancelTask
 */

import type { Env } from "../env";
import { callerHeaders, taskStub, type TaskCaller } from "../relay/AgentTaskDO";
import type { FitClaims } from "./fit";
import type { AgentTask, JRPCError, JRPCRequest, JRPCResponse } from "./types";

function jrpcOk(id: string | number | null, result: unknown): Response {
  const body: JRPCResponse = { jsonrpc: "2.0", id, result };
  return Response.json(body);
}

function jrpcErr(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Response {
  const error: JRPCError = { code, message };
  if (data !== undefined) error.data = data;
  return Response.json({ jsonrpc: "2.0", id, error } satisfies JRPCResponse);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function extractIssueKey(params: Record<string, unknown>): string | undefined {
  const message = asRecord(params.message);
  const meta = asRecord(message?.metadata);
  if (typeof meta?.issueKey === "string" && meta.issueKey.trim()) return meta.issueKey.trim();

  const parts = Array.isArray(message?.parts) ? message.parts : [];
  for (const part of parts) {
    const p = asRecord(part);
    const partMeta = asRecord(p?.metadata);
    if (typeof partMeta?.issueKey === "string" && partMeta.issueKey.trim()) {
      return partMeta.issueKey.trim();
    }
    const data = asRecord(p?.data);
    const issue = asRecord(data?.issue ?? data?.workItem);
    const fields = asRecord(issue?.fields);
    if (typeof fields?.key === "string" && fields.key.trim()) return fields.key.trim();
    if (typeof issue?.key === "string" && issue.key.trim()) return issue.key.trim();
    if (typeof data?.issueKey === "string" && data.issueKey.trim()) return data.issueKey.trim();
  }
  if (typeof params.issueKey === "string") return params.issueKey;
  return undefined;
}

function extractInvocationType(params: Record<string, unknown>): string | undefined {
  const message = asRecord(params.message);
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  for (const part of parts) {
    const data = asRecord(asRecord(part)?.data);
    if (typeof data?.invocationType === "string") return data.invocationType;
  }
  return undefined;
}

function extractUserToken(request: Request): string {
  return (
    request.headers.get("x-forge-oauth-user") ??
    request.headers.get("x-forge-oauth-user-token") ??
    ""
  ).trim();
}

/** The site, and the installation when the FIT names one, that every task is bound to. */
function callerFromClaims(claims: FitClaims): TaskCaller | null {
  const cloudId = claims.cloudId?.trim() ?? "";
  if (!cloudId) return null;
  return { cloudId, installationId: claims.installationId?.trim() || null };
}

/** The same error for a missing task and for another site's task, so task IDs cannot be probed. */
function taskNotFound(id: string | number | null): Response {
  return jrpcErr(id, -32001, "Task not found.");
}

async function handleSendMessage(
  id: string | number | null,
  params: unknown,
  caller: TaskCaller,
  claims: FitClaims,
  userToken: string,
  env: Env,
): Promise<Response> {
  const p = asRecord(params) ?? {};
  const message = asRecord(p.message);

  // Existing paused task resume: Jira may re-send with contextId/task id.
  const existingTaskId =
    (typeof p.id === "string" && p.id.trim()) ||
    (typeof message?.taskId === "string" && message.taskId.trim()) ||
    "";
  const contextId =
    (typeof p.contextId === "string" && p.contextId) ||
    (typeof message?.contextId === "string" && message.contextId) ||
    crypto.randomUUID();
  const taskId = existingTaskId || crypto.randomUUID();

  // The Durable Object is named after the caller's site, so a task ID sent from another
  // site can never reach, resume or approve this site's task.
  const stub = taskStub(env, caller, taskId);

  const assignment = {
    taskId,
    contextId,
    message: p.message,
    apiBaseUrl: claims.apiBaseUrl,
    // Recorded as the approver when this message approves or rejects a paused task.
    actorAccountId: claims.principal,
    userToken,
    issueKey: extractIssueKey(p),
    invocationType: extractInvocationType(p),
  };

  const resp = await stub.fetch("https://agent-task/send", {
    method: "POST",
    headers: { "content-type": "application/json", ...callerHeaders(caller) },
    body: JSON.stringify(assignment),
  });
  if (!resp.ok) return taskNotFound(id);
  const task = (await resp.json()) as AgentTask;
  // A2A SendMessage result wraps the task.
  return jrpcOk(id, { task });
}

async function handleGetTask(
  id: string | number | null,
  params: unknown,
  caller: TaskCaller,
  env: Env,
): Promise<Response> {
  const p = asRecord(params) ?? {};
  const taskId = typeof p.id === "string" ? p.id.trim() : "";
  if (!taskId) return jrpcErr(id, -32602, "Missing required param: id");

  const resp = await taskStub(env, caller, taskId).fetch("https://agent-task/get", {
    headers: callerHeaders(caller),
  });
  const task = resp.ok ? ((await resp.json()) as AgentTask | null) : null;
  if (!task) return taskNotFound(id);
  return jrpcOk(id, task);
}

async function handleCancelTask(
  id: string | number | null,
  params: unknown,
  caller: TaskCaller,
  env: Env,
): Promise<Response> {
  const p = asRecord(params) ?? {};
  const taskId = typeof p.id === "string" ? p.id.trim() : "";
  if (!taskId) return jrpcErr(id, -32602, "Missing required param: id");

  const resp = await taskStub(env, caller, taskId).fetch("https://agent-task/cancel", {
    method: "POST",
    headers: callerHeaders(caller),
  });
  const task = resp.ok ? ((await resp.json()) as AgentTask | null) : null;
  if (!task) return taskNotFound(id);
  return jrpcOk(id, task);
}

export async function handleJsonRpc(
  request: Request,
  claims: FitClaims,
  env: Env,
): Promise<Response> {
  let body: JRPCRequest;
  try {
    body = (await request.json()) as JRPCRequest;
  } catch {
    return jrpcErr(null, -32700, "Parse error");
  }

  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jrpcErr(body?.id ?? null, -32600, "Invalid Request");
  }

  const id = body.id ?? null;
  const params = body.params ?? {};
  const userToken = extractUserToken(request);

  // Safe operational log (no tokens / FIT / message bodies).
  console.log(
    JSON.stringify({
      level: "info",
      msg: "a2a_jsonrpc",
      method: body.method,
      cloudId: claims.cloudId ?? null,
      hasUserToken: Boolean(userToken),
      hasIssueKey: Boolean(extractIssueKey(asRecord(body.params) ?? {})),
    }),
  );

  // Every task method is scoped to the FIT's site; a token without one is refused.
  const caller = callerFromClaims(claims);
  const missingSite = () => jrpcErr(id, -32602, "FIT is missing context.cloudId.");

  switch (body.method) {
    case "SendMessage":
    case "message/send":
    case "tasks/send":
    case "SendStreamingMessage":
      // Streaming not implemented; treat as sync SendMessage (polling).
      return caller ? handleSendMessage(id, params, caller, claims, userToken, env) : missingSite();
    case "GetTask":
    case "tasks/get":
      return caller ? handleGetTask(id, params, caller, env) : missingSite();
    case "CancelTask":
    case "tasks/cancel":
      return caller ? handleCancelTask(id, params, caller, env) : missingSite();
    default:
      return jrpcErr(id, -32601, `Method not found: ${body.method}`);
  }
}
