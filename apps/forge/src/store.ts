import crypto from "node:crypto";
import { kvs, WhereConditions } from "@forge/kvs";

export interface StoredChat {
  chat_id: string;
  site_id: string;
  node_id: string | null;
  issue_key: string | null;
  title: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface StoredChatMessage {
  message_id: string;
  chat_id: string;
  site_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  route_tier: string | null;
  model_used: string | null;
  latency_ms: number | null;
  tool_steps_json: string | null;
  created_at: string;
}

export interface StoredApproval {
  approval_id: string;
  site_id: string;
  node_id: string;
  issue_key: string | null;
  action_type: string;
  command: string;
  summary: string;
  requested_by: string;
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  decided_by: string | null;
  decision_reason: string | null;
  execution_output: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredAuditEvent {
  event_id: string;
  site_id: string;
  node_id: string | null;
  issue_key: string | null;
  actor: string;
  event_type: string;
  status: string;
  detail_json: string;
  created_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function randomHex(bytes = 6): string {
  return crypto.randomBytes(bytes).toString("hex");
}

/** Safety stop for one listing; keys come back in ascending order. */
const MAX_SCAN = 2000;

async function listByPrefix<T>(prefix: string, maxItems = MAX_SCAN): Promise<Array<{ key: string; value: T }>> {
  const items: Array<{ key: string; value: T }> = [];
  let cursor: string | undefined;

  do {
    const query = kvs.query().where("key", WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) {
      query.cursor(cursor);
    }
    const page = await query.getMany<T>();
    for (const entry of page.results) {
      items.push({ key: entry.key, value: entry.value });
      if (items.length >= maxItems) {
        return items;
      }
    }
    cursor = page.nextCursor;
  } while (cursor);

  return items;
}

// ---------------- Chats & Messages ----------------

export async function listChatsStore(siteId: string): Promise<StoredChat[]> {
  const rows = await listByPrefix<StoredChat>(`chat:${siteId}:`);
  return rows
    .map((r) => r.value)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export async function createChatStore(params: {
  siteId: string;
  actor: string;
  title: string;
  nodeId: string | null;
  issueKey: string | null;
}): Promise<StoredChat> {
  const chatId = `chat_${randomHex(8)}`;
  const ts = nowIso();
  const chat: StoredChat = {
    chat_id: chatId,
    site_id: params.siteId,
    node_id: params.nodeId,
    issue_key: params.issueKey,
    title: (params.title || "Operator Session").trim().slice(0, 120),
    created_by: params.actor,
    created_at: ts,
    updated_at: ts,
  };
  await kvs.set(`chat:${params.siteId}:${chatId}`, chat);
  return chat;
}

export async function deleteChatStore(siteId: string, chatId: string): Promise<boolean> {
  const existing = await kvs.get<StoredChat>(`chat:${siteId}:${chatId}`);
  if (!existing) {
    return false;
  }
  const msgRows = await listByPrefix<StoredChatMessage>(`msg:${siteId}:${chatId}:`);
  for (let i = 0; i < msgRows.length; i += 25) {
    await Promise.all(msgRows.slice(i, i + 25).map((m) => kvs.delete(m.key)));
  }
  await kvs.delete(`chat:${siteId}:${chatId}`);
  return true;
}

export async function listMessagesStore(siteId: string, chatId: string): Promise<StoredChatMessage[]> {
  const rows = await listByPrefix<StoredChatMessage>(`msg:${siteId}:${chatId}:`);
  return rows
    .map((r) => r.value)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(-100);
}

export async function appendMessageStore(params: {
  siteId: string;
  chatId: string;
  role: "user" | "assistant" | "system";
  content: string;
  routeTier?: string | null;
  modelUsed?: string | null;
  latencyMs?: number | null;
  toolSteps?: Array<Record<string, unknown>> | null;
  updateTitle?: string;
}): Promise<StoredChatMessage> {
  const messageId = `msg_${randomHex(8)}`;
  const ts = nowIso();
  const msg: StoredChatMessage = {
    message_id: messageId,
    chat_id: params.chatId,
    site_id: params.siteId,
    role: params.role,
    content: params.content.slice(0, 16000),
    route_tier: params.routeTier ?? null,
    model_used: params.modelUsed ?? null,
    latency_ms: params.latencyMs ?? null,
    tool_steps_json: params.toolSteps ? JSON.stringify(params.toolSteps).slice(0, 16000) : null,
    created_at: ts,
  };

  await kvs.set(`msg:${params.siteId}:${params.chatId}:${ts}_${messageId}`, msg);

  const chat = await kvs.get<StoredChat>(`chat:${params.siteId}:${params.chatId}`);
  if (chat) {
    chat.updated_at = ts;
    if (params.updateTitle && params.updateTitle.trim()) {
      chat.title = params.updateTitle.trim().slice(0, 120);
    }
    await kvs.set(`chat:${params.siteId}:${params.chatId}`, chat);
  }

  return msg;
}

// ---------------- HITL Approvals ----------------

export async function listApprovalsStore(siteId: string, issueKey?: string | null): Promise<StoredApproval[]> {
  const rows = await listByPrefix<StoredApproval>(`apr:${siteId}:`);
  return rows
    .map((r) => r.value)
    .filter((a) => !issueKey || a.issue_key === issueKey)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 100);
}

export async function getApprovalStore(siteId: string, approvalId: string): Promise<StoredApproval | undefined> {
  return kvs.get<StoredApproval>(`apr:${siteId}:${approvalId}`);
}

export async function createApprovalStore(params: {
  siteId: string;
  nodeId: string;
  issueKey: string | null;
  actionType: string;
  command: string;
  summary: string;
  requestedBy: string;
}): Promise<StoredApproval> {
  const approvalId = `apr_${randomHex(8)}`;
  const ts = nowIso();
  const record: StoredApproval = {
    approval_id: approvalId,
    site_id: params.siteId,
    node_id: params.nodeId,
    issue_key: params.issueKey,
    action_type: params.actionType,
    command: params.command.slice(0, 4096),
    summary: params.summary.slice(0, 512),
    requested_by: params.requestedBy,
    status: "pending",
    decided_by: null,
    decision_reason: null,
    execution_output: null,
    created_at: ts,
    updated_at: ts,
  };
  await kvs.set(`apr:${params.siteId}:${approvalId}`, record);
  return record;
}

export async function updateApprovalStore(siteId: string, approval: StoredApproval): Promise<StoredApproval> {
  approval.updated_at = nowIso();
  await kvs.set(`apr:${siteId}:${approval.approval_id}`, approval);
  return approval;
}

// ---------------- Audit Trail ----------------

export async function appendAuditStore(params: {
  siteId: string;
  nodeId?: string | null;
  issueKey?: string | null;
  actor: string;
  eventType: string;
  status: string;
  detail: Record<string, unknown>;
}): Promise<StoredAuditEvent> {
  const eventId = `evt_${randomHex(8)}`;
  const ts = nowIso();
  const event: StoredAuditEvent = {
    event_id: eventId,
    site_id: params.siteId,
    node_id: params.nodeId ?? null,
    issue_key: params.issueKey ?? null,
    actor: params.actor,
    event_type: params.eventType,
    status: params.status,
    detail_json: JSON.stringify(params.detail).slice(0, 4096),
    created_at: ts,
  };
  await kvs.set(`aud:${params.siteId}:${ts}_${eventId}`, event);
  return event;
}

export async function listAuditStore(
  siteId: string,
  issueKey?: string | null,
  limit = 50,
): Promise<StoredAuditEvent[]> {
  const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);
  const rows = await listByPrefix<StoredAuditEvent>(`aud:${siteId}:`);
  return rows
    .map((r) => r.value)
    .filter((e) => !issueKey || e.issue_key === issueKey)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, safeLimit);
}
