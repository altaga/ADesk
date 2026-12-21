/**
 * AgentTaskDO — Durable Object for A2A agent task lifecycle.
 *
 * One DO instance per site and task ID (see `taskStub`). Stores state in DO
 * Storage; uses an alarm for near-immediate async diagnosis so the initial
 * SendMessage returns quickly with TASK_STATE_WORKING while the Jetson
 * analyzes code & telemetry in the background.
 *
 * A task answers only to the site that created it, and a proposal runs only
 * after an explicit approval (see `parseDecision`).
 */

import { describeExecutionError, formatExecutionResult } from "../a2a/result";
import { markdownToAdf } from "../a2a/adf";
import type { Env } from "../env";
import type { StoredAgentTask, TaskState, WireMessage } from "../a2a/types";
import { toWireTask } from "../a2a/types";
import {
  runDiagnosis,
  getRelayConnected,
  fetchViaDo,
  type ProposedDecision,
} from "../a2a/diagnose";

/** The site, and the installation when the token names one, that a verified Forge Invocation Token speaks for. */
export interface TaskCaller {
  cloudId: string;
  installationId: string | null;
}

interface TaskDecision {
  outcome: "approved" | "rejected";
  /** Atlassian account ID from the FIT `principal` claim; null when the token carried no user. */
  decidedBy: string | null;
  decidedAt: string;
}

interface StoredTaskState {
  task: StoredAgentTask;
  /** The site that created the task; no other site can read, cancel or resume it. */
  cloudId: string;
  /** The installation that created the task, when its token named one. */
  installationId?: string | null;
  siteId: string;
  issueKey?: string;
  apiBaseUrl?: string;
  userToken?: string;
  userPrompt?: string;
  proposed?: ProposedDecision;
  pendingExecution?: boolean;
  decision?: TaskDecision;
}

const DIAGNOSIS_ALARM_DELAY_MS = 300;
const HISTORY_LIMIT = 20;

const CALLER_CLOUD_HEADER = "x-adesk-caller-cloud-id";
const CALLER_INSTALLATION_HEADER = "x-adesk-caller-installation-id";

const APPROVE_REPLIES = ["approve", "approved", "i approve", "aprobar", "apruebo", "aprobado"];
const REJECT_REPLIES = [
  "reject",
  "rejected",
  "deny",
  "denied",
  "decline",
  "no",
  "cancel",
  "rechazar",
  "rechazo",
  "rechazado",
  "cancelar",
];
/** The legacy kiosk prompt in `diagnose.ts` asks for this phrase instead of "approve". */
const ACTION_APPROVE_REPLIES: Record<string, string[]> = { recover_kiosk: ["recover kiosk"] };

const DECISION_HELP =
  "Reply **reject** to cancel it. Any other reply keeps the request pending and runs nothing.";

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Tasks are addressed by site and task ID together, so a token from one site never
 * reaches another site's task, whatever task ID it sends.
 */
export function taskStub(env: Env, caller: TaskCaller, taskId: string): DurableObjectStub {
  return env.AGENT_TASK.get(env.AGENT_TASK.idFromName(JSON.stringify([caller.cloudId, taskId])));
}

/** Headers that carry the verified caller to the task's Durable Object on every route. */
export function callerHeaders(caller: TaskCaller): Record<string, string> {
  const headers: Record<string, string> = { [CALLER_CLOUD_HEADER]: caller.cloudId };
  if (caller.installationId) headers[CALLER_INSTALLATION_HEADER] = caller.installationId;
  return headers;
}

function callerFrom(request: Request): TaskCaller | null {
  const cloudId = request.headers.get(CALLER_CLOUD_HEADER)?.trim() ?? "";
  if (!cloudId) return null;
  return {
    cloudId,
    installationId: request.headers.get(CALLER_INSTALLATION_HEADER)?.trim() || null,
  };
}

/** Same site, and the same installation when the task recorded one. */
function ownedBy(stored: StoredTaskState, caller: TaskCaller): boolean {
  if (!stored.cloudId || stored.cloudId !== caller.cloudId) return false;
  return !stored.installationId || stored.installationId === caller.installationId;
}

function isInterrupted(state: TaskState): boolean {
  return state === "auth-required" || state === "input-required";
}

/** Uniform answer for a missing task and for another site's task, so task IDs cannot be probed. */
function taskNotFound(): Response {
  return Response.json(null, { status: 404 });
}

export class AgentTaskDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.ctx = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    // Every route needs the verified caller; without one, fail closed.
    const caller = callerFrom(request);
    if (!caller) return taskNotFound();

    if (pathname === "/send" && request.method === "POST") return this.handleSend(request, caller);
    if (pathname === "/get" && request.method === "GET") return this.handleGet(caller);
    if (pathname === "/cancel" && request.method === "POST") return this.handleCancel(caller);
    if (pathname === "/resume" && request.method === "POST") return this.handleResume(request, caller);
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  async alarm(): Promise<void> {
    const stored = await this.ctx.storage.get<StoredTaskState>("state");
    if (!stored || stored.task.status.state !== "working") return;

    try {
      if (stored.pendingExecution && stored.proposed?.endpoint) {
        // Spend the approval before anything runs, so a retried alarm cannot run it twice.
        stored.pendingExecution = false;
        await this.ctx.storage.put("state", stored);
        if (stored.apiBaseUrl && stored.userToken && stored.issueKey) {
          await this.transitionJiraIssue(
            stored.apiBaseUrl,
            stored.userToken,
            stored.issueKey,
            "indeterminate",
          );
        }
        const outcome = await this.executeProposedDecision(stored);
        // The result names who approved the run, when the token identified them.
        const resultText = stored.decision
          ? `${decisionLine(stored.decision)}\n\n${outcome.message}`
          : outcome.message;
        stored.task.status = {
          state: outcome.ok ? "completed" : "failed",
          messageText: resultText,
          timestamp: nowIso(),
        };
        await this.ctx.storage.put("state", stored);
        if (stored.apiBaseUrl && stored.userToken && stored.issueKey && outcome.message) {
          await this.postJiraComment(
            stored.apiBaseUrl,
            stored.userToken,
            stored.issueKey,
            resultText,
          ).catch(() => undefined);
          if (outcome.ok) {
            await this.transitionJiraIssue(
              stored.apiBaseUrl,
              stored.userToken,
              stored.issueKey,
              "done",
            );
          }
        }
        return;
      }

      // Pull real Jira issue summary + description + status from Atlassian REST API when available.
      const jiraFields =
        stored.apiBaseUrl && stored.userToken && stored.issueKey
          ? await this.fetchJiraIssueFields(stored.apiBaseUrl, stored.userToken, stored.issueKey)
          : null;

      // Move card to In Progress on the Jira board as soon as EdgeOps starts working.
      if (stored.apiBaseUrl && stored.userToken && stored.issueKey) {
        await this.transitionJiraIssue(
          stored.apiBaseUrl,
          stored.userToken,
          stored.issueKey,
          "indeterminate",
          jiraFields?.statusCategoryKey,
        );
      }

      const diagnosis = await runDiagnosis(this.env, stored.siteId, stored.issueKey, {
        issueKey: stored.issueKey,
        summary: jiraFields?.summary ?? "",
        description: jiraFields?.description ?? "",
        userPrompt: stored.userPrompt ?? "",
      });

      if (diagnosis.needsAuth) {
        stored.task.status = {
          state: "auth-required",
          messageText: `${diagnosis.authMessage ?? "Authorization required to continue."}\n\n${DECISION_HELP}`,
          timestamp: nowIso(),
        };
        if (diagnosis.proposed) stored.proposed = diagnosis.proposed;
      } else {
        stored.task.status = {
          state: "completed",
          messageText: diagnosis.summary,
          timestamp: nowIso(),
        };
      }
    } catch (err) {
      stored.task.status = {
        state: "failed",
        messageText: `Diagnosis error: ${err instanceof Error ? err.message : "unexpected failure"}`,
        timestamp: nowIso(),
      };
    }

    await this.ctx.storage.put("state", stored);

    if (
      stored.apiBaseUrl &&
      stored.userToken &&
      stored.issueKey &&
      stored.task.status.messageText
    ) {
      await this.postJiraComment(
        stored.apiBaseUrl,
        stored.userToken,
        stored.issueKey,
        stored.task.status.messageText,
      ).catch(() => undefined);
    }
  }

  private async handleSend(request: Request, caller: TaskCaller): Promise<Response> {
    const assignment = (await request.json()) as {
      taskId: string;
      contextId?: string;
      message?: unknown;
      apiBaseUrl?: string;
      actorAccountId?: string | null;
      userToken?: string;
      issueKey?: string;
    };

    const existing = await this.ctx.storage.get<StoredTaskState>("state");
    if (existing && !ownedBy(existing, caller)) return taskNotFound();
    // Only interrupted (non-terminal) tasks can resume on the same task id.
    if (existing && isInterrupted(existing.task.status.state)) {
      return this.resumeWithReply(
        existing,
        assignment.message,
        assignment.actorAccountId,
        assignment.userToken,
      );
    }

    const now = nowIso();
    let issueKey = assignment.issueKey;
    if (!issueKey && assignment.message) {
      issueKey = extractIssueKey(assignment.message);
    }

    const history: WireMessage[] = [];
    let userPrompt = "";
    if (assignment.message && typeof assignment.message === "object") {
      const msg = assignment.message as Record<string, unknown>;
      const parts = extractTextParts(msg);
      userPrompt = parts.map((p) => p.text).join("\n").trim().slice(0, 4000);
      history.push({
        role: "ROLE_USER",
        parts,
        messageId:
          typeof msg.messageId === "string" ? msg.messageId : crypto.randomUUID(),
        taskId: assignment.taskId,
        contextId: assignment.contextId,
      });
    }

    const task: StoredAgentTask = {
      id: assignment.taskId,
      contextId: assignment.contextId,
      status: {
        state: "working",
        messageText: `ADesk EdgeOps is analyzing the edge node${issueKey ? ` for ${issueKey}` : ""}…`,
        timestamp: now,
      },
      history,
    };

    const stored: StoredTaskState = {
      task,
      cloudId: caller.cloudId,
      installationId: caller.installationId,
      siteId: caller.cloudId,
      issueKey,
      apiBaseUrl: assignment.apiBaseUrl,
      userToken: assignment.userToken,
      userPrompt,
    };

    await this.ctx.storage.put("state", stored);
    await this.ctx.storage.setAlarm(Date.now() + DIAGNOSIS_ALARM_DELAY_MS);

    return Response.json(toWireTask(task, issueKey));
  }

  private async handleGet(caller: TaskCaller): Promise<Response> {
    const stored = await this.ctx.storage.get<StoredTaskState>("state");
    if (!stored || !ownedBy(stored, caller)) return taskNotFound();
    return Response.json(toWireTask(stored.task, stored.issueKey));
  }

  private async handleCancel(caller: TaskCaller): Promise<Response> {
    const stored = await this.ctx.storage.get<StoredTaskState>("state");
    if (!stored || !ownedBy(stored, caller)) return taskNotFound();

    const finalStates: TaskState[] = ["completed", "canceled", "failed", "rejected"];
    if (!finalStates.includes(stored.task.status.state)) {
      stored.task.status = { state: "canceled", timestamp: nowIso() };
      await this.ctx.storage.put("state", stored);
    }
    return Response.json(toWireTask(stored.task, stored.issueKey));
  }

  private async handleResume(request: Request, caller: TaskCaller): Promise<Response> {
    const stored = await this.ctx.storage.get<StoredTaskState>("state");
    if (!stored || !ownedBy(stored, caller)) return taskNotFound();
    if (!isInterrupted(stored.task.status.state)) {
      return Response.json(toWireTask(stored.task, stored.issueKey));
    }

    const body = (await request.json()) as {
      message?: unknown;
      actorAccountId?: string | null;
      userToken?: string;
    };
    return this.resumeWithReply(stored, body.message, body.actorAccountId, body.userToken);
  }

  /**
   * A reply to an interrupted task. On `auth-required`, only an explicit approval runs the
   * proposal and an explicit rejection ends the task; anything else changes nothing.
   */
  private async resumeWithReply(
    stored: StoredTaskState,
    message: unknown,
    actorAccountId?: string | null,
    newUserToken?: string,
  ): Promise<Response> {
    if (newUserToken) stored.userToken = newUserToken;
    recordUserReply(stored, message);

    if (stored.task.status.state === "auth-required") {
      const decision = parseDecision(message, stored.proposed?.action);

      if (decision === "unclear") {
        stored.task.status = {
          state: "auth-required",
          messageText: reminderText(stored.proposed),
          timestamp: nowIso(),
        };
        await this.ctx.storage.put("state", stored);
        return Response.json(toWireTask(stored.task, stored.issueKey));
      }

      if (decision === "reject") {
        const rejected = recordDecision(stored, "rejected", actorAccountId);
        const text = rejectedText(stored.proposed, rejected);
        stored.pendingExecution = false;
        stored.task.status = { state: "rejected", messageText: text, timestamp: rejected.decidedAt };
        await this.ctx.storage.put("state", stored);
        if (stored.apiBaseUrl && stored.userToken && stored.issueKey) {
          await this.postJiraComment(
            stored.apiBaseUrl,
            stored.userToken,
            stored.issueKey,
            text,
          ).catch(() => undefined);
        }
        return Response.json(toWireTask(stored.task, stored.issueKey));
      }

      if (stored.proposed?.endpoint) {
        const approved = recordDecision(stored, "approved", actorAccountId);
        stored.pendingExecution = true;
        stored.task.status = {
          state: "working",
          messageText: approvedText(stored.proposed, approved),
          timestamp: approved.decidedAt,
        };
        await this.ctx.storage.put("state", stored);
        await this.ctx.storage.setAlarm(Date.now() + 200);
        return Response.json(toWireTask(stored.task, stored.issueKey));
      }
      // An approval with nothing pending runs nothing: diagnose again, which asks anew.
    }

    stored.task.status = {
      state: "working",
      messageText: `ADesk EdgeOps is analyzing${stored.issueKey ? ` ${stored.issueKey}` : ""}…`,
      timestamp: nowIso(),
    };
    await this.ctx.storage.put("state", stored);
    await this.ctx.storage.setAlarm(Date.now() + DIAGNOSIS_ALARM_DELAY_MS);
    return Response.json(toWireTask(stored.task, stored.issueKey));
  }

  private async executeProposedDecision(
    stored: StoredTaskState,
  ): Promise<{ ok: boolean; message: string }> {
    const proposed = stored.proposed;
    if (!proposed) {
      return { ok: false, message: "No pending action found to execute." };
    }

    const candidateNodeIds: string[] = [];
    if (proposed.nodeId) candidateNodeIds.push(proposed.nodeId);

    const rows = await this.env.DB.prepare(
      "SELECT node_id FROM nodes WHERE site_id = ? ORDER BY last_seen_at DESC LIMIT 5",
    )
      .bind(stored.siteId)
      .all<{ node_id: string }>();

    for (const row of rows.results ?? []) {
      if (!candidateNodeIds.includes(row.node_id)) {
        candidateNodeIds.push(row.node_id);
      }
    }

    for (const nodeId of candidateNodeIds) {
      const connected = await getRelayConnected(this.env, nodeId);
      if (!connected) continue;

      if (proposed.endpoint === "/api/agent/execute-decision") {
        const body = JSON.stringify({
          ...(proposed.payload ?? {}),
          action_type: proposed.action,
          approved: true,
          approval_id: stored.task.id,
        });
        const res = await fetchViaDo(this.env, nodeId, "/api/agent/execute-decision", "POST", body);
        if (res.ok) {
          try {
            const parsed = JSON.parse(res.body) as { data?: Record<string, unknown> };
            const inner = parsed.data ?? {};
            const innerResult =
              inner.result && typeof inner.result === "object"
                ? (inner.result as Record<string, unknown>)
                : null;
            const actionOk =
              inner.ok !== false &&
              (proposed.action !== "firmware_ota" || innerResult?.flashed !== false) &&
              (proposed.action !== "recover_kiosk" || innerResult?.state === "running");
            return {
              ok: actionOk,
              message: formatExecutionResult(proposed.action, inner, actionOk, nodeId, stored.task.id),
            };
          } catch {
            return {
              ok: true,
              message: `Authorized action \`${proposed.action}\` completed on node ${nodeId}.`,
            };
          }
        }
        return {
          ok: false,
          message: `## Action failed${"\n\n"}${describeExecutionError(res.body)}${"\n\n"}Action \`${proposed.action}\` · Node \`${nodeId}\` · HTTP ${res.status}`,
        };
      }

      // Legacy kiosk recover endpoint
      const res = await fetchViaDo(this.env, nodeId, proposed.endpoint, "POST");
      if (res.ok) {
        return {
          ok: true,
          message: "The node accepted the kiosk recovery. The service resumes shortly.",
        };
      }
      if (res.status === 404) {
        return {
          ok: false,
          message: "Authorization recorded; recover endpoint not yet deployed on this edge node.",
        };
      }
      return {
        ok: false,
        message: `Recovery attempt returned HTTP ${res.status}. Check edge node logs.`,
      };
    }

    return {
      ok: false,
      message: "Authorization recorded; no online edge node found to run the approved action.",
    };
  }

  private async fetchJiraIssueFields(
    apiBaseUrl: string,
    userToken: string,
    issueKey: string,
  ): Promise<{ summary: string; description: string; statusCategoryKey?: string } | null> {
    try {
      const resp = await fetch(
        `${apiBaseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description,status`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${userToken}`,
          },
        },
      );
      if (!resp.ok) {
        await logJiraFailure("read_issue", resp);
        return null;
      }
      const data = (await resp.json()) as {
        fields?: {
          summary?: string;
          description?: unknown;
          status?: { statusCategory?: { key?: string } };
        };
      };
      return {
        summary: String(data.fields?.summary ?? ""),
        description: adfToPlainText(data.fields?.description).slice(0, 6000),
        statusCategoryKey: data.fields?.status?.statusCategory?.key,
      };
    } catch {
      return null;
    }
  }

  private async transitionJiraIssue(
    apiBaseUrl: string,
    userToken: string,
    issueKey: string,
    targetCategory: "indeterminate" | "done",
    currentCategoryKey?: string,
  ): Promise<boolean> {
    if (currentCategoryKey === targetCategory) return true;
    try {
      const trResp = await fetch(
        `${apiBaseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${userToken}`,
          },
        },
      );
      if (!trResp.ok) {
        await logJiraFailure("list_transitions", trResp);
        return false;
      }
      const trData = (await trResp.json()) as {
        transitions?: Array<{
          id?: string;
          name?: string;
          to?: { statusCategory?: { key?: string } };
        }>;
      };
      const transitions = trData.transitions ?? [];
      const pattern =
        targetCategory === "indeterminate"
          ? /\b(in progress|working|active|en progreso|en curso)\b/i
          : /\b(done|resolved|closed|resuelto|cerrado)\b/i;
      const match =
        transitions.find((t) => t.to?.statusCategory?.key === targetCategory) ??
        transitions.find((t) => pattern.test(t.name ?? ""));
      if (!match?.id) return false;

      const doTr = await fetch(
        `${apiBaseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${userToken}`,
          },
          body: JSON.stringify({ transition: { id: match.id } }),
        },
      );
      if (!doTr.ok) await logJiraFailure("transition_issue", doTr);
      return doTr.ok;
    } catch {
      return false;
    }
  }

  private async postJiraComment(
    apiBaseUrl: string,
    userToken: string,
    issueKey: string,
    text: string,
  ): Promise<void> {
    if (!text) return;
    const resp = await fetch(`${apiBaseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        body: markdownToAdf(`**ADesk EdgeOps**\n\n${text}`),
      }),
    });
    if (!resp.ok) await logJiraFailure("comment", resp);
  }
}

/** Jira updates are best effort, but a refused one must be visible. Never logs tokens or content. */
async function logJiraFailure(operation: string, response: Response): Promise<void> {
  let reason = "";
  try {
    // The gateway's own explanation, for example "Unauthorized; scope does not match".
    const body = JSON.parse((await response.text()).slice(0, 2000)) as { message?: unknown };
    if (typeof body.message === "string") reason = body.message.slice(0, 120);
  } catch {
    // The body is not a gateway error.
  }
  console.log(
    JSON.stringify({ level: "warn", msg: "jira_call_failed", operation, status: response.status, reason }),
  );
}

export type ReplyDecision = "approve" | "reject" | "unclear";

/**
 * Reads a reply to an auth-required task as an explicit decision. A text part, or a data
 * part's `decision` field, must be exactly an approval or a rejection word once Markdown,
 * a leading mention of the agent and trailing punctuation are removed. "Approve, but…",
 * "yes" or an empty reply are not decisions, and parts that disagree cancel each other.
 */
export function parseDecision(message: unknown, action?: string): ReplyDecision {
  const approveWords = new Set([
    ...APPROVE_REPLIES,
    ...((action && ACTION_APPROVE_REPLIES[action]) || []),
  ]);
  const rejectWords = new Set(REJECT_REPLIES);
  let approves = false;
  let rejects = false;
  for (const reply of replyTexts(message)) {
    const text = normalizeReply(reply);
    if (approveWords.has(text)) approves = true;
    if (rejectWords.has(text)) rejects = true;
  }
  if (approves === rejects) return "unclear";
  return approves ? "approve" : "reject";
}

function replyTexts(message: unknown): string[] {
  const parts = asRecord(message)?.parts;
  const texts: string[] = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    const p = asRecord(part);
    if (typeof p?.text === "string") texts.push(p.text.slice(0, 200));
    const decision = asRecord(p?.data)?.decision;
    if (typeof decision === "string") texts.push(decision.slice(0, 200));
  }
  return texts;
}

function normalizeReply(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\[~accountid:[^\]]*\]/g, " ")
    .replace(/^\s*@(?:adesk edgeops|adesk|edgeops)\b/, " ")
    .replace(/[*_`~"'“”‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?,;:]+$/, "")
    .trim();
}

function recordDecision(
  stored: StoredTaskState,
  outcome: TaskDecision["outcome"],
  actorAccountId?: string | null,
): TaskDecision {
  const decision: TaskDecision = {
    outcome,
    decidedBy: actorAccountId?.trim() || null,
    decidedAt: nowIso(),
  };
  stored.decision = decision;
  stored.task.metadata = { ...(stored.task.metadata ?? {}), decision };
  // No tokens and no account ID in logs: the account ID stays on the task and the work item.
  console.log(
    JSON.stringify({
      level: "info",
      msg: "a2a_task_decision",
      taskId: stored.task.id,
      cloudId: stored.cloudId,
      outcome,
      identified: decision.decidedBy !== null,
    }),
  );
  return decision;
}

function decisionLine(decision: TaskDecision): string {
  const verb = decision.outcome === "approved" ? "Approved" : "Rejected";
  return decision.decidedBy
    ? `${verb} by Atlassian account \`${decision.decidedBy}\` at ${decision.decidedAt}.`
    : `${verb} at ${decision.decidedAt}; the invocation token did not identify the user.`;
}

function approvedText(proposed: ProposedDecision, decision: TaskDecision): string {
  const run =
    proposed.action === "firmware_ota"
      ? "the atomic pipeline (`firmware_ota`: patch → PlatformIO build → wireless OTA)"
      : `\`${proposed.action}\``;
  return `${decisionLine(decision)} Running ${run}…`;
}

function rejectedText(proposed: ProposedDecision | undefined, decision: TaskDecision): string {
  const proposal = proposed
    ? ` The proposal was \`${proposed.action}\`${proposed.summary ? `: ${proposed.summary}` : ""}.`
    : "";
  return `${decisionLine(decision)} Nothing ran on the edge node.${proposal}`;
}

function reminderText(proposed: ProposedDecision | undefined): string {
  const pending = proposed
    ? `Pending: \`${proposed.action}\`${proposed.summary ? ` (${proposed.summary})` : ""}${
        proposed.nodeId ? ` on node \`${proposed.nodeId}\`` : ""
      }.`
    : "A request is pending.";
  return [
    "Nothing ran: that reply is not an explicit decision.",
    pending,
    "Reply **approve** to run it, or **reject** to cancel it.",
  ].join("\n");
}

function recordUserReply(stored: StoredTaskState, message: unknown): void {
  const msg = asRecord(message);
  if (!msg) return;
  const history = stored.task.history ?? [];
  history.push({
    role: "ROLE_USER",
    parts: extractTextParts(msg),
    messageId: typeof msg.messageId === "string" ? msg.messageId : crypto.randomUUID(),
    taskId: stored.task.id,
    contextId: stored.task.contextId,
  });
  stored.task.history = history.slice(-HISTORY_LIMIT);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function adfToPlainText(node: unknown): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToPlainText).filter(Boolean).join(" ");
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (Array.isArray(obj.content)) {
      return obj.content.map(adfToPlainText).filter(Boolean).join("\n");
    }
  }
  return "";
}

function extractTextParts(msg: Record<string, unknown>): Array<{
  text: string;
  mediaType?: string;
  metadata?: Record<string, unknown>;
}> {
  const parts = Array.isArray(msg.parts) ? msg.parts : [];
  const out: Array<{ text: string; mediaType?: string; metadata?: Record<string, unknown> }> = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === "string") {
      out.push({
        text: p.text.slice(0, 2000),
        mediaType: typeof p.mediaType === "string" ? p.mediaType : "text/plain",
        metadata: {},
      });
    }
  }
  if (out.length === 0) {
    out.push({ text: stringify(msg).slice(0, 500), mediaType: "text/plain", metadata: {} });
  }
  return out;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 2000);
  try {
    return JSON.stringify(value).slice(0, 2000);
  } catch {
    return String(value).slice(0, 2000);
  }
}

function extractIssueKey(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const msg = message as Record<string, unknown>;
  if (typeof msg.issueKey === "string") return msg.issueKey;
  const parts = Array.isArray(msg.parts) ? (msg.parts as unknown[]) : [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    const meta = p.metadata;
    if (meta && typeof meta === "object") {
      const m = meta as Record<string, unknown>;
      if (typeof m.issueKey === "string") return m.issueKey;
    }
    const data = p.data;
    if (data && typeof data === "object") {
      const d = data as Record<string, unknown>;
      if (typeof d.issueKey === "string") return d.issueKey;
      const issue = d.issue;
      if (issue && typeof issue === "object") {
        const fields = (issue as Record<string, unknown>).fields;
        if (fields && typeof fields === "object") {
          const key = (fields as Record<string, unknown>).key;
          if (typeof key === "string") return key;
        }
      }
    }
  }
  return undefined;
}
