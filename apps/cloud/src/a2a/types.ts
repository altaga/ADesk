/**
 * A2A polling subset for Jira remote agents (SendMessage / GetTask / CancelTask).
 *
 * Wire format matches Atlassian explore-forge-remote-agent / protobuf JSON:
 *   states → TASK_STATE_*
 *   roles  → ROLE_*
 *   parts  → { text, mediaType, metadata } (no type/kind)
 */

/** Internal lifecycle states (mapped to wire enums on serialize). */
export type TaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "auth-required"
  | "completed"
  | "canceled"
  | "failed"
  | "rejected";

/** Wire-format task state enums expected by Jira. */
export type WireTaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_AUTH_REQUIRED"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_UNSPECIFIED";

export type WireRole = "ROLE_USER" | "ROLE_AGENT";

export interface WireTextPart {
  text: string;
  mediaType?: string;
  metadata?: Record<string, unknown>;
  filename?: string;
}

export interface WireMessage {
  role: WireRole;
  parts: WireTextPart[];
  messageId: string;
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
  timestamp?: string;
}

export interface WireTaskStatus {
  state: WireTaskState;
  message?: WireMessage;
  timestamp: string;
}

/** Task shape returned to Jira over JSON-RPC. */
export interface AgentTask {
  id: string;
  contextId?: string;
  status: WireTaskStatus;
  history?: WireMessage[];
  artifacts?: unknown[];
  metadata?: Record<string, unknown>;
}

/** Internal stored task (lowercase states for DO logic). */
export interface StoredAgentTask {
  id: string;
  contextId?: string;
  status: {
    state: TaskState;
    messageText?: string;
    timestamp: string;
  };
  history?: WireMessage[];
  artifacts?: unknown[];
  metadata?: Record<string, unknown>;
}

export interface JRPCRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: unknown;
}

export interface JRPCError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JRPCResponse<T = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: T;
  error?: JRPCError;
}

const STATE_TO_WIRE: Record<TaskState, WireTaskState> = {
  submitted: "TASK_STATE_SUBMITTED",
  working: "TASK_STATE_WORKING",
  "input-required": "TASK_STATE_INPUT_REQUIRED",
  "auth-required": "TASK_STATE_AUTH_REQUIRED",
  completed: "TASK_STATE_COMPLETED",
  canceled: "TASK_STATE_CANCELED",
  failed: "TASK_STATE_FAILED",
  rejected: "TASK_STATE_REJECTED",
};

export function toWireState(state: TaskState): WireTaskState {
  return STATE_TO_WIRE[state] ?? "TASK_STATE_UNSPECIFIED";
}

export function agentWireMessage(
  taskId: string,
  contextId: string | undefined,
  text: string,
): WireMessage {
  return {
    role: "ROLE_AGENT",
    parts: [
      {
        text,
        mediaType: "text/markdown",
        metadata: {},
      },
    ],
    messageId: crypto.randomUUID(),
    taskId,
    contextId,
  };
}

function defaultStatusText(state: TaskState, issueKey?: string): string {
  const target = issueKey ? ` ${issueKey}` : "";
  switch (state) {
    case "working":
    case "submitted":
      return `ADesk EdgeOps is diagnosing${target}…`;
    case "auth-required":
      return "Authorization required to continue.";
    case "input-required":
      return "More input is required to continue.";
    case "completed":
      return "Diagnosis complete.";
    case "failed":
      return "ADesk EdgeOps hit an error while diagnosing.";
    case "canceled":
      return "Task canceled.";
    case "rejected":
      return "Task rejected.";
    default:
      return "ADesk EdgeOps is working…";
  }
}

export function toWireTask(stored: StoredAgentTask, issueKey?: string): AgentTask {
  // Jira expects status.message even for TASK_STATE_WORKING (see remote-agents docs).
  const text = stored.status.messageText?.trim() || defaultStatusText(stored.status.state, issueKey);
  return {
    id: stored.id,
    contextId: stored.contextId,
    status: {
      state: toWireState(stored.status.state),
      message: agentWireMessage(stored.id, stored.contextId, text),
      timestamp: stored.status.timestamp,
    },
    history: stored.history,
    artifacts: stored.artifacts,
    metadata: stored.metadata,
  };
}
