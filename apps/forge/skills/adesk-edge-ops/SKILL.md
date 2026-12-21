---
name: adesk-edge-ops
description: Triage edge incidents, assign issues to ADesk EdgeOps or on-site Field Engineers, inspect paired edge nodes, analyze M5Core firmware code autonomously on the Jetson, check telemetry and OTA status, traverse Teamwork Graph context, and queue HITL approvals.
---

# ADesk Edge Operations Skill

Use the ADesk tools in sequence:
1. Call `get-connected-context` and `get-teamwork-graph` to read the active Jira issue, stakeholders, linked issues, and matching Confluence runbooks.
2. Call `list-nodes` to discover paired edge nodes and verify which ones are online.
3. For firmware changes, bugs, or code questions, call `analyze-edge-code` so the Jetson inspects real `firmware/m5core` sources, live telemetry, and M5Core LAN reachability, and produces a grounded decision + unified diff preview.
4. For general diagnostics, call `get-node-telemetry`, `get-m5core-ota-status`, `run-readonly-diagnostic`, or `read-node-file`.
5. As `ADesk Triage`, call `assign-jira-issue` to route software/firmware/OTA issues to `"edgeops"` (`ADesk EdgeOps`) and physical, power, network, or USB hardware security events to `"field_tech"` (on-site Field Engineer). The action never changes the status: `ADesk EdgeOps` or the engineer moves the ticket when work starts.
6. Never bypass human review for mutating changes, and never ask for multiple sequential confirmations for the same change: call `request-node-approval` ONCE (with `actionType: "firmware_ota"` and JSON command `{ "rel_path", "instruction", "target_host" }`), and explicitly state in `summary` the full atomic pipeline that approving will execute (apply patch -> PlatformIO compile with auto-rollback -> wireless OTA push to M5Core).
