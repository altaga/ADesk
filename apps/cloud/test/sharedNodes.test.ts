// Run: npm --workspace=@adesk/cloud test  (Node 22.6+ strips the TypeScript types)
import assert from "node:assert/strict";
import { test } from "node:test";

import { guestProxyDecision, isGuestDecisionAction, parseSharedNodeIds } from "../src/sharedNodes.ts";

const NODE_A = "node_0123456789abcdef";
const NODE_B = "node_fedcba9876543210";

test("unset or malformed configuration shares nothing", () => {
  assert.equal(parseSharedNodeIds(undefined).size, 0);
  assert.equal(parseSharedNodeIds("").size, 0);
  assert.equal(parseSharedNodeIds(" , ,").size, 0);
  assert.equal(parseSharedNodeIds("node_123").size, 0);
  assert.equal(parseSharedNodeIds("NODE_0123456789ABCDEF").size, 0);
  assert.equal(parseSharedNodeIds("node_0123456789abcdef; DROP TABLE nodes").size, 0);
  assert.equal(parseSharedNodeIds("*").size, 0);
});

test("valid IDs are kept, malformed ones ignored, at most three", () => {
  assert.deepEqual([...parseSharedNodeIds(` ${NODE_A} ,bad,${NODE_B}`)], [NODE_A, NODE_B]);
  const many = ["node_0000000000000001", "node_0000000000000002", "node_0000000000000003", "node_0000000000000004"];
  assert.equal(parseSharedNodeIds(many.join(",")).size, 3);
});

test("guests may read, chat, run guarded commands and drill the kiosk", () => {
  for (const [method, path] of [
    ["GET", "/health"],
    ["GET", "/api/telemetry"],
    ["GET", "/api/workspace/file?path=README.md"],
    ["GET", "/api/demo/kiosk/status"],
    ["POST", "/api/chat/turn"],
    ["POST", "/api/tools/parse-and-run"],
    ["POST", "/api/actions/execute"],
    ["POST", "/api/demo/kiosk/fault"],
    ["POST", "/api/demo/kiosk/recover"],
  ]) {
    assert.equal(guestProxyDecision(method, path, {}).allowed, true, `${method} ${path}`);
  }
});

test("guests never reach firmware, OTA, monitor resets or unknown routes", () => {
  for (const [method, path] of [
    ["POST", "/api/ota/m5core/build"],
    ["POST", "/api/ota/m5core/flash"],
    ["POST", "/api/ota/m5core/codegen"],
    ["POST", "/api/ota/m5core/patch"],
    ["POST", "/api/ota/m5core/rollback"],
    ["GET", "/api/ota/m5core/health?target_host=169.254.169.254"],
    ["POST", "/api/watchdog/check-now"],
    ["POST", "/api/watchdog/usb/reset-baseline"],
    ["POST", "/api/security/baseline/reset"],
    ["GET", "/api/telemetry/"],
    ["GET", "/api/chat/turn"],
    ["POST", "/api/telemetry"],
    ["PUT", "/api/actions/execute"],
    ["GET", "/api/unknown"],
  ]) {
    assert.equal(guestProxyDecision(method, path, {}).allowed, false, `${method} ${path}`);
  }
});

test("guests may run only the kiosk recovery decision, without device fields", () => {
  for (const action of ["firmware_ota", "firmware_codegen", "firmware_rollback", "shell", "RECOVER_KIOSK", ""]) {
    const decision = guestProxyDecision("POST", "/api/agent/execute-decision", { action_type: action, approved: true });
    assert.equal(decision.allowed, false, action);
  }
  assert.equal(guestProxyDecision("POST", "/api/agent/execute-decision", undefined).allowed, false);
  assert.equal(guestProxyDecision("POST", "/api/agent/execute-decision", ["recover_kiosk"]).allowed, false);

  const kiosk = guestProxyDecision("POST", "/api/agent/execute-decision", {
    action_type: "recover_kiosk",
    approved: true,
    approval_id: "apr_1",
    target_host: "10.0.0.5",
    rel_path: "src/main.cpp",
    instruction: "rewrite",
  });
  assert.equal(kiosk.allowed, true);
  assert.deepEqual(kiosk.allowed && kiosk.payload, { action_type: "recover_kiosk", approved: true, approval_id: "apr_1" });
  assert.equal(isGuestDecisionAction("recover_kiosk"), true);
  assert.equal(isGuestDecisionAction("firmware_ota"), false);
});

test("guest analysis never points the node at another host", () => {
  const decision = guestProxyDecision("POST", "/api/agent/analyze", {
    issue_key: "ADESK-1",
    target_host: "169.254.169.254",
  });
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.allowed && decision.payload, { issue_key: "ADESK-1" });
});
