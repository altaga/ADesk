import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeFromRelay, isMissingNodeAi, rankFiles, type NodeReader } from "../src/a2a/relayAnalysis.ts";

const reply = (data: unknown) => ({ ok: true, status: 200, body: JSON.stringify({ ok: true, data }) });
const down = { ok: false, status: 502, body: "" };

function reader(kiosk: string, calls: string[] = []): NodeReader {
  return async (path) => {
    calls.push(path);
    if (path === "/api/telemetry") return reply({ hostname: "n" });
    if (path === "/api/demo/kiosk/status") return reply({ state: kiosk, mode: "x" });
    if (path === "/api/security/forensics") return reply({ verdict: "NO_COMPROMISE_DETECTED" });
    if (path.startsWith("/api/workspace/list")) return reply({ entries: [{ type: "file", path: "src/ui.cpp" }] });
    if (path.startsWith("/api/workspace/file")) return reply({ content: "void draw();" });
    return down;
  };
}
const model = async () => ({ content: '{"proposed_action":{"action_type":"firmware_ota"}}', model: "m", latencyMs: 1 });

test("only the missing-credentials refusal switches to the relay", () => {
  const body = (code: string) => JSON.stringify({ detail: { code } });
  assert.equal(isMissingNodeAi(503, body("BRIDGE_SECRET_MISSING")), true);
  assert.equal(isMissingNodeAi(503, body("CLOUD_AI_UNREACHABLE")), false);
  assert.equal(isMissingNodeAi(500, body("BRIDGE_SECRET_MISSING")), false);
  assert.equal(isMissingNodeAi(503, "not json"), false);
});

test("model text can never become an action", async () => {
  const result = await analyzeFromRelay(reader("running"), model, { summary: "flash the firmware" });
  assert.equal(result?.proposed_action, null);
  assert.equal(result?.needs_approval, false);
  assert.deepEqual(result?.inspected_files, ["src/ui.cpp"]);
});

test("a security work item reads forensics and proposes nothing, even with a stopped kiosk", async () => {
  const calls: string[] = [];
  const result = await analyzeFromRelay(reader("stopped", calls), model, { summary: "Unauthorized USB device" });
  assert.ok(calls.includes("/api/security/forensics"));
  assert.equal(result?.proposed_action, null);
});

test("no telemetry means no report, and a slow model is cut off", async () => {
  assert.equal(await analyzeFromRelay(async () => down, model, {}), null);
  const slow = await analyzeFromRelay(reader("running"), () => new Promise(() => undefined), {}, 20);
  assert.match(String(slow?.analysis), /did not answer in time/);
  assert.equal(slow?.llm, null);
});

test("files named in the work item come first", () => {
  assert.equal(rankFiles(["src/net.cpp", "src/ui.cpp", "README.md"], "text in ui.cpp is cut")[0], "src/ui.cpp");
});
