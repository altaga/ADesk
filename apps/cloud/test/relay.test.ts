// The judge's path and its limits, through the real Worker. Run: npm --workspace=@adesk/cloud test
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import {
  APP_ARI,
  BRIDGE_SECRET,
  evaluationNode,
  JUDGE_SITE,
  OWNER_SITE,
  PRIVATE_NODE,
  SHARED_NODE,
  startRelay,
} from "./harness.ts";

type Relay = Awaited<ReturnType<typeof startRelay>>;

async function settled(relay: Relay, site: string, id: string) {
  for (let i = 0; i < 100; i += 1) {
    const { result } = await relay.a2a(site, "GetTask", { id });
    if (result.status.state !== "TASK_STATE_WORKING") return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("task did not settle");
}

const text = (task: any): string => task.status.message.parts.map((part: any) => part.text).join("\n");
const say = (value: string, taskId?: string) => ({
  message: { role: "ROLE_USER", messageId: crypto.randomUUID(), taskId, parts: [{ text: value, metadata: { issueKey: "OPS-1" } }] },
});

describe("a site that never paired a node", () => {
  let relay: Relay;
  let seen: Awaited<ReturnType<Relay["connectNode"]>>["seen"];
  const node = { kiosk: "stopped" as "running" | "stopped" };
  before(async () => {
    relay = await startRelay();
    ({ seen } = await relay.connectNode(SHARED_NODE, evaluationNode(node)));
    await relay.connectNode(PRIVATE_NODE, evaluationNode({ kiosk: "running" }));
  });
  after(() => relay.stop());

  test("sees only the shared node, without its owner", async () => {
    const { status, json } = await relay.signed(JUDGE_SITE, "GET", "/api/v1/nodes");
    assert.equal(status, 200);
    assert.deepEqual(json.data.nodes.map((n: any) => [n.node_id, n.connected, n.shared, "site_id" in n]), [
      [SHARED_NODE, true, true, false],
    ]);
  });

  test("reads live telemetry but cannot reach a private node or a firmware route", async () => {
    assert.equal((await relay.proxy(JUDGE_SITE, SHARED_NODE, "GET", "/api/telemetry")).json.data.hostname, "eval");
    assert.equal((await relay.proxy(JUDGE_SITE, PRIVATE_NODE, "GET", "/api/telemetry")).status, 404);
    const flash = await relay.proxy(JUDGE_SITE, SHARED_NODE, "POST", "/api/ota/m5core/flash", { approved: true });
    assert.deepEqual([flash.status, flash.json.error.code], [403, "SHARED_NODE_ROUTE_DENIED"]);
    assert.ok(!seen.some((request) => request.path.includes("flash")));
  });

  test("gets an analysis although the node has no cloud AI credentials", async () => {
    const { status, json } = await relay.proxy(JUDGE_SITE, SHARED_NODE, "POST", "/api/agent/analyze", {
      issue_key: "OPS-1",
      summary: "Kiosk is down",
      target_host: "169.254.169.254",
    });
    assert.equal(status, 200);
    assert.equal(json.data.analyzed_by, "relay");
    assert.match(json.data.analysis, /llama-3\.3-70b.*max=700/);
    assert.equal(json.data.proposed_action.action_type, "recover_kiosk");
    const analyze = seen.find((request) => request.path === "/api/agent/analyze");
    assert.ok(analyze && !analyze.body.includes("169.254"));
  });

  test("two calls with the same request ID each get their own reply", async () => {
    const [a, b] = await Promise.all([
      relay.proxy(JUDGE_SITE, SHARED_NODE, "GET", "/api/telemetry"),
      relay.proxy(JUDGE_SITE, SHARED_NODE, "GET", "/api/demo/kiosk/status"),
    ]);
    assert.equal(a.json.data.hostname, "eval");
    assert.equal(b.json.data.state, "stopped");
    assert.equal(new Set(seen.map((request) => request.id)).size, seen.length);
  });

  test("assigns EdgeOps, approves once, and the work item reaches Done", async () => {
    node.kiosk = "stopped";
    const sent = await relay.a2a(JUDGE_SITE, "SendMessage", say("Diagnose this"));
    const id = sent.result.task.id;
    const waiting = await settled(relay, JUDGE_SITE, id);
    assert.equal(waiting.status.state, "TASK_STATE_AUTH_REQUIRED");
    assert.match(text(waiting), /approve/);
    assert.doesNotMatch(text(waiting), /demo/i);

    // Another site cannot see or approve it, and an unclear reply runs nothing.
    assert.equal((await relay.a2a(OWNER_SITE, "GetTask", { id })).error.code, -32001);
    const vague = await relay.a2a(JUDGE_SITE, "SendMessage", say("yes, but later", id));
    assert.equal(vague.result.task.status.state, "TASK_STATE_AUTH_REQUIRED");
    assert.ok(!seen.some((request) => request.path === "/api/agent/execute-decision"));

    await relay.a2a(JUDGE_SITE, "SendMessage", say("approve", id));
    const done = await settled(relay, JUDGE_SITE, id);
    assert.equal(done.status.state, "TASK_STATE_COMPLETED");
    assert.match(text(done), /Kiosk service recovered/);
    assert.equal(node.kiosk, "running");

    const runs = seen.filter((request) => request.path === "/api/agent/execute-decision");
    assert.equal(runs.length, 1);
    assert.deepEqual(JSON.parse(runs[0].body), { action_type: "recover_kiosk", approved: true, approval_id: id });
    // Jira is updated right after the task settles.
    const lastMove = () => {
      const moves = relay.jiraCalls.filter((c) => c.method === "POST" && c.path.endsWith("/transitions"));
      return moves.length ? JSON.parse(moves.at(-1)!.body).transition.id : null;
    };
    const commented = () => relay.jiraCalls.filter((c) => c.path.endsWith("/comment")).length;
    // Starting and resuming can both move it to In Progress, so wait for Done itself.
    for (let i = 0; i < 50 && (lastMove() !== "31" || commented() < 2); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(lastMove(), "31");
    assert.ok(commented() >= 2);
  });

  test("a rejection ends the task and runs nothing", async () => {
    node.kiosk = "stopped";
    const before = seen.filter((request) => request.path === "/api/agent/execute-decision").length;
    const id = (await relay.a2a(JUDGE_SITE, "SendMessage", say("Diagnose this"))).result.task.id;
    await settled(relay, JUDGE_SITE, id);
    const rejected = await relay.a2a(JUDGE_SITE, "SendMessage", say("reject", id));
    assert.equal(rejected.result.task.status.state, "TASK_STATE_REJECTED");
    assert.equal(seen.filter((request) => request.path === "/api/agent/execute-decision").length, before);
  });

  /** Assigns a work item and returns the Jira calls made until EdgeOps stops calling. */
  async function jiraCallsFor(claims: Record<string, unknown>) {
    const start = relay.jiraCalls.length;
    const sent = await relay.a2a(JUDGE_SITE, "SendMessage", say("Diagnose this"), claims);
    await settled(relay, JUDGE_SITE, sent.result.task.id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return relay.jiraCalls.slice(start);
  }
  const app = { id: APP_ARI, installationId: `install-${JUDGE_SITE}` };
  const comments = (calls: any[]) => calls.filter((c) => c.path.endsWith("/comment"));

  test("Jira is reached through the current base URL, or one built from the site", async () => {
    const tenantApiBaseUrl = `https://api.atlassian.com/ex/jira/${JUDGE_SITE}`;
    assert.equal(comments(await jiraCallsFor({ app })).length, 1);
    const both = { ...app, tenantApiBaseUrl, apiBaseUrl: "https://deprecated.example" };
    assert.equal(comments(await jiraCallsFor({ app: both })).length, 1);
  });

  test("Jira is called as Jira when the token names the Confluence base URL", async () => {
    const tenantApiBaseUrl = `https://api.atlassian.com/ex/confluence/${JUDGE_SITE}`;
    const calls = await jiraCallsFor({ app: { ...app, tenantApiBaseUrl } });
    assert.equal(comments(calls).length, 1);
    assert.ok(calls.every((c) => c.path.startsWith(`/ex/jira/${JUDGE_SITE}/rest/api/3/`)));
  });
});

describe("when something is down", () => {
  test("a failed model leaves a report of the observed facts and says so", async () => {
    const relay = await startRelay({ ai: "fail" });
    try {
      await relay.connectNode(SHARED_NODE, evaluationNode({ kiosk: "stopped" }));
      const { status, json } = await relay.proxy(JUDGE_SITE, SHARED_NODE, "POST", "/api/agent/analyze", {});
      assert.equal(status, 200);
      assert.match(json.data.analysis, /did not answer.*kiosk service is stopped/);
      assert.equal(json.data.llm, null);
      const chat = await relay.signed(JUDGE_SITE, "POST", "/api/v1/ai/complete", { messages: [{ role: "user", content: "hi" }] });
      assert.deepEqual([chat.status, chat.json.error.code], [502, "AI_UNAVAILABLE"]);
    } finally {
      await relay.stop();
    }
  });

  test("an offline node answers 503, and a kiosk that will not start is a failed task", async () => {
    const relay = await startRelay();
    try {
      const offline = await relay.proxy(JUDGE_SITE, SHARED_NODE, "GET", "/api/telemetry");
      assert.deepEqual([offline.status, offline.json.error.code], [503, "NODE_OFFLINE"]);

      await relay.connectNode(SHARED_NODE, evaluationNode({ kiosk: "stopped", starts: false }));
      const id = (await relay.a2a(JUDGE_SITE, "SendMessage", say("Diagnose this"))).result.task.id;
      await settled(relay, JUDGE_SITE, id);
      await relay.a2a(JUDGE_SITE, "SendMessage", say("approve", id));
      const failed = await settled(relay, JUDGE_SITE, id);
      assert.equal(failed.status.state, "TASK_STATE_FAILED");
      assert.match(text(failed), /did not start/);
      const moves = relay.jiraCalls.filter((c) => c.method === "POST" && c.path.endsWith("/transitions"));
      assert.ok(moves.every((move) => JSON.parse(move.body).transition.id !== "31"));
    } finally {
      await relay.stop();
    }
  });
});

describe("authentication", () => {
  let relay: Relay;
  before(async () => {
    relay = await startRelay();
  });
  after(() => relay.stop());

  test("unsigned, wrongly signed, stale and replayed calls get 401", async () => {
    assert.equal((await relay.call("/api/v1/nodes")).status, 401);
    const send = (override: object) => relay.signed(OWNER_SITE, "GET", "/api/v1/nodes", undefined, override);
    assert.equal((await send({ secret: `${BRIDGE_SECRET}x` })).status, 401);
    assert.equal((await send({ timestamp: Math.floor(Date.now() / 1000) - 301 })).status, 401);
    assert.equal((await send({ nonce: "nonce-used-twice" })).status, 200);
    assert.equal((await send({ nonce: "nonce-used-twice" })).status, 401);
  });

  test("a wrong node token and a missing or foreign Forge token get 401", async () => {
    assert.equal((await relay.connectNode(SHARED_NODE, () => null, "wrong")).status, 401);
    assert.equal((await relay.call("/a2a/json-rpc", { method: "POST", body: "{}" })).status, 401);
    const foreign = await relay.a2a(JUDGE_SITE, "GetTask", { id: "x" }, { app: { id: "ari:cloud:ecosystem::app/other" } });
    assert.equal(foreign.error.code, "UNAUTHORIZED");
  });

  test("a site cannot remove another site's installation", async () => {
    const other = await relay.signed(JUDGE_SITE, "POST", "/atlassian/pre-uninstall", { cloudId: OWNER_SITE });
    assert.deepEqual([other.status, other.json.error.code], [403, "SITE_MISMATCH"]);
    assert.equal((await relay.signed(JUDGE_SITE, "POST", "/atlassian/installed", { cloudId: JUDGE_SITE })).status, 200);
  });

  test("a pairing code works once and gives the node to the site that asked", async () => {
    const start = await relay.signed(JUDGE_SITE, "POST", "/api/v1/nodes/pair/start", { node_name: "mine" });
    const claim = () =>
      relay.call("/api/v1/nodes/pair/claim", { method: "POST", body: JSON.stringify({ code: start.json.data.code }) });
    const first = await claim();
    assert.equal(first.status, 201);
    assert.equal(((await first.json()) as any).data.site_id, JUDGE_SITE);
    assert.equal((await claim()).status, 401);
  });
});
