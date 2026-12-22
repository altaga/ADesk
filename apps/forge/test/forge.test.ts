// The Forge backend with storage and Atlassian replaced at the platform edge.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { loadForge, type ForgeWorld } from "./harness.ts";

const SITE = "22222222-2222-4222-8222-222222222222";
const context = { cloudId: SITE, accountId: "account-1" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let nodeReply: (path: string, payload: any) => Response;
let sent: Array<{ path: string; payload: any }>;
let transitions: string[];
let comments: any[];
let world: ForgeWorld;

const jira: ForgeWorld["jira"] = async (path, init) => {
  if (path.includes("/transitions")) {
    if (init?.method === "POST") {
      transitions.push(JSON.parse(init.body!).transition.id);
      return new Response(null, { status: 204 });
    }
    return json({
      transitions: [
        { id: "21", name: "In Progress", to: { statusCategory: { key: "indeterminate" } } },
        { id: "31", name: "Done", to: { statusCategory: { key: "done" } } },
      ],
    });
  }
  if (init?.method === "POST") {
    if (path.endsWith("/comment")) comments.push(JSON.parse(init.body!).body);
    return json({ id: "1" }, 201);
  }
  return json({ key: "OPS-1", fields: { summary: "Kiosk is down", status: { name: "To Do", statusCategory: { key: "new" } } } });
};

beforeEach(() => {
  sent = [];
  transitions = [];
  comments = [];
  nodeReply = () => json({ ok: true, data: {} });
  world = {
    store: new Map(),
    jira,
    confluence: async () => json({ results: [] }),
    relay: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : {};
      if (url.endsWith("/api/v1/nodes")) return json({ ok: true, data: { nodes: [{ node_id: "node_1", name: "n", connected: true }] } });
      if (url.endsWith("/api/v1/ai/complete")) {
        sent.push({ path: "ai", payload: body });
        return json({ ok: true, data: { content: "## Situation", route_tier: body.tier, model: "m", latency_ms: 1 } });
      }
      sent.push({ path: body.path, payload: body.payload });
      return nodeReply(body.path, body.payload);
    },
  };
});

const load = async () => {
  const forge = await loadForge(world);
  return {
    forge,
    invoke: (functionKey: string, payload: object = {}) => forge.resolverHandler({ call: { functionKey, payload }, context }),
  };
};

const PROPOSAL = {
  ok: true,
  data: { decision: "recover_kiosk", needs_approval: true, proposed_action: { action_type: "recover_kiosk", summary: "Restart it" } },
};

test("an analysis that needs approval queues one, and approving it runs the action and closes the work item", async () => {
  const { invoke } = await load();
  nodeReply = (path) =>
    path === "/api/agent/analyze" ? json(PROPOSAL) : json({ ok: true, data: { ok: true, result: { state: "running" } } });
  const analyzed = await invoke("analyzeEdgeCode", { node_id: "node_1", selected_issue_key: "OPS-1" });
  const id = analyzed.data.queued_approval.approval_id;
  assert.equal(analyzed.data.queued_approval.status, "pending");
  assert.ok(!sent.some((call) => call.path === "/api/agent/execute-decision"));

  const decided = await invoke("decideApproval", { approval_id: id, decision: "approve" });
  assert.equal(decided.data.approval.status, "executed");
  assert.deepEqual(sent.at(-1)!.payload.approval_id, id);
  assert.equal(transitions.at(-1), "31");

  const again = await invoke("decideApproval", { approval_id: id, decision: "approve" });
  assert.equal(again.error.code, "INVALID_STATE");
});

test("an approved command that exits with an error is failed and leaves the work item open", async () => {
  const { invoke } = await load();
  nodeReply = () => json({ ok: true, data: { exit_code: 1, stderr: "no such service" } });
  const created = await invoke("createApproval", { node_id: "node_1", selected_issue_key: "OPS-1", command: "restart x", summary: "s" });
  const decided = await invoke("decideApproval", { approval_id: created.data.approval.approval_id, decision: "approve" });
  assert.equal(decided.data.approval.status, "failed");
  assert.deepEqual(transitions, []);
});

test("a kiosk that does not start is an error and leaves the work item open", async () => {
  const { invoke } = await load();
  nodeReply = () => json({ ok: true, data: { state: "stopped" } });
  const result = await invoke("recoverKiosk", { node_id: "node_1", selected_issue_key: "OPS-1" });
  assert.equal(result.error.code, "KIOSK_NOT_RUNNING");
  assert.deepEqual(transitions, []);
});

test("the edge refusal keeps its code, so the shell can queue an approval", async () => {
  const { invoke } = await load();
  nodeReply = () => json({ detail: { code: "APPROVAL_REQUIRED", message: "Needs approval." } }, 403);
  const result = await invoke("runReadonlyDiagnostic", { node_id: "node_1", command: "touch x" });
  assert.deepEqual([result.ok, result.error.code], [false, "APPROVAL_REQUIRED"]);
});

test("an unreachable relay is a readable error, not an exception", async () => {
  world.relay = async () => {
    throw new Error("socket");
  };
  const { invoke } = await load();
  assert.equal((await invoke("listNodes")).error.code, "RELAY_UNREACHABLE");
});

test("guided diagnosis tells the model the kiosk state and works without Confluence", async () => {
  world.confluence = async () => {
    throw new Error("Confluence is not installed");
  };
  const { invoke } = await load();
  nodeReply = (path) =>
    json({ ok: true, data: path === "/api/telemetry" ? { hostname: "n" } : { state: "stopped", mode: "service_stopped" } });
  const result = await invoke("runGuidedDiagnosis", { node_id: "node_1", selected_issue_key: "OPS-1" });
  assert.equal(result.ok, true);
  const ai = sent.find((call) => call.path === "ai")!.payload;
  assert.match(ai.system, /Kiosk service: stopped/);
  assert.doesNotMatch(ai.system, /CPU: 0%/);
  assert.equal(ai.max_tokens, 900);
  const { data } = await invoke("getChatMessages", { chat_id: result.data.chat_id });
  assert.match(data.messages[0].content, /^Diagnose OPS-1/);
});

test("the newest records survive long histories, and deleting a chat removes all of it", async () => {
  const { invoke } = await load();
  const chat = (await invoke("createChat", { title: "t" })).data.chat.chat_id;
  const stamp = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
  for (let i = 0; i < 250; i += 1) {
    world.store.set(`msg:${SITE}:${chat}:${stamp(i)}_m${i}`, { content: `m${i}`, role: "user", created_at: stamp(i) });
    world.store.set(`aud:${SITE}:${stamp(i)}_e${i}`, { event_id: `e${i}`, created_at: stamp(i) });
  }
  assert.equal((await invoke("getChatMessages", { chat_id: chat })).data.messages.at(-1).content, "m249");
  assert.equal((await invoke("listAudit", { scope: "all" })).data.events[0].event_id, "e249");
  await invoke("deleteChat", { chat_id: chat });
  assert.ok(![...world.store.keys()].some((key) => key.startsWith("msg:") || key.startsWith("chat:")));
});

test("a new work item about an edge node is triaged with the node's analysis", async () => {
  const { forge } = await load();
  nodeReply = () => json({ ok: true, data: { ...PROPOSAL.data, analysis: "The service is stopped.", telemetry: { hostname: "n" } } });
  const result = await forge.onIssueCreatedTrigger({ issue: { key: "OPS-1", fields: { summary: "Edge kiosk is down" } } }, { cloudId: SITE });
  assert.equal(result.commentPosted, true);
  assert.match(result.queuedApprovalId, /^apr_/);
});

test("the desk reports what the node returned, never what the model guessed before the checks ran", async () => {
  const { invoke } = await load();
  const relay = world.relay;
  const asked: any[] = [];
  let second: () => Response = () => json({ ok: true, data: { content: "Disk is at 44%.\n```run\nreboot\n```", model: "m", latency_ms: 1 } });
  world.relay = async (url, init) => {
    if (!url.endsWith("/api/v1/ai/complete")) return relay(url, init);
    asked.push(JSON.parse(init.body!));
    return asked.length % 2
      ? json({ ok: true, data: { content: "```run\ndf -h\n```\nThe kiosk has failed with PID 12345.", model: "m", latency_ms: 1 } })
      : second();
  };
  let tools: () => Response = () =>
    json({ ok: true, data: { tool_steps: [{ tool: "run", target: "df -h", status: "ok", output: "/dev/root 57G 25G 44% /" }], proposed_approvals: [] } });
  nodeReply = (path) => (path === "/api/tools/parse-and-run" ? tools() : json({ ok: true, data: {} }));
  const ask = async () =>
    (await invoke("sendChatMessage", { node_id: "node_1", message: "Check the disk usage", tier: "auto" })).data.assistant_message.content;

  assert.equal(await ask(), "Disk is at 44%.");
  // Without a local model, inspection goes to the larger cloud model.
  assert.equal(asked[0].tier, "cloud_heavy");
  assert.match(asked[1].messages.at(-1).content, /57G 25G 44%/);

  second = () => json({ ok: false, error: { code: "AI_ERROR", message: "x" } }, 502);
  assert.match(await ask(), /Read their output directly/);

  // The node's own kiosk state answers a status question; nothing waits for approval.
  const status = "systemctl status kiosk";
  tools = () =>
    json({ ok: true, data: { tool_steps: [{ tool: "run", target: status, status: "approval_required", output: "Queued" }], proposed_approvals: [{ action_type: "shell", command: status, summary: "s" }] } });
  nodeReply = (path) =>
    path === "/api/tools/parse-and-run" ? tools() : json({ ok: true, data: path.includes("kiosk") ? { state: "running", mode: "nominal" } : {} });
  second = () => json({ ok: true, data: { content: "The kiosk is running.", model: "m", latency_ms: 1 } });
  assert.equal(await ask(), "The kiosk is running.");
  assert.match(asked.at(-1).messages.at(-1).content, /Kiosk service: running/);
  assert.equal((await invoke("listApprovals", { scope: "all" })).data.approvals.length, 0);

  tools = () => json({ ok: false, error: { code: "NODE_OFFLINE", message: "x" } }, 503);
  assert.match(await ask(), /no findings are available/);
});

test("a model that restarts the kiosk through systemctl queues the node's recovery, once", async () => {
  const { invoke } = await load();
  const relay = world.relay;
  world.relay = async (url, init) =>
    url.endsWith("/api/v1/ai/complete")
      ? json({ ok: true, data: { content: "```run\nsystemctl start kiosk\n```", route_tier: "cloud_heavy", model: "m", latency_ms: 1 } })
      : relay(url, init);
  const proposed = ["systemctl start kiosk", "Recover Kiosk", "systemctl stop kiosk", "systemctl start kiosk; reboot", "recover_kiosk && reboot"];
  nodeReply = (path) =>
    path === "/api/tools/parse-and-run"
      ? json({ ok: true, data: { tool_steps: [], proposed_approvals: proposed.map((command) => ({ action_type: "shell", command, summary: "s" })) } })
      : json({ ok: true, data: {} });
  await invoke("runGuidedDiagnosis", { node_id: "node_1", selected_issue_key: "OPS-1" });
  await invoke("runGuidedDiagnosis", { node_id: "node_1", selected_issue_key: "OPS-1" });
  const { approvals } = (await invoke("listApprovals", { selected_issue_key: "OPS-1" })).data;
  // Only the exact restart is translated; anything else still asks as the shell command it is.
  assert.deepEqual(approvals.map((a: any) => a.action_type).sort(), ["recover_kiosk", "shell", "shell", "shell"]);
  assert.ok(!sent.some((call) => call.path === "/api/agent/execute-decision"));
});

test("Jira comments are formatted text, never raw JSON or Markdown", async () => {
  const { forge, invoke } = await load();
  nodeReply = (path) =>
    path === "/api/agent/analyze"
      ? json({ ok: true, data: { ...PROPOSAL.data, analysis: "## Finding\nThe service is `stopped`.", telemetry: { hostname: "n" } } })
      : json({ ok: true, data: { ok: true, action_type: "recover_kiosk", result: { state: "running", pid: 7 } } });
  const { queuedApprovalId } = await forge.onIssueCreatedTrigger({ issue: { key: "OPS-1", fields: { summary: "Edge kiosk is down" } } }, { cloudId: SITE });
  assert.ok(comments[0].content.some((node: any) => node.type === "heading" && node.content[0].text === "Finding"));
  await invoke("decideApproval", { approval_id: queuedApprovalId, decision: "approve" });
  const audit = JSON.stringify(comments[1]);
  assert.match(audit, /Restart it/);
  assert.match(audit, /running/);
  assert.doesNotMatch(audit, /\\"|\*\*|pid/);
});

test("Rovo cannot queue an action type the node does not know", async () => {
  const { forge } = await load();
  const queue = (actionType: string) =>
    forge.requestNodeApprovalAction(
      { nodeId: "node_0123456789abcdef", command: "c", summary: "s", actionType, context: { cloudId: SITE } },
      { principal: { accountId: "account-1" }, cloudId: SITE },
    );
  assert.equal((await queue("format_disk")).ok, false);
  assert.equal((await queue("recover_kiosk")).ok, true);
});
