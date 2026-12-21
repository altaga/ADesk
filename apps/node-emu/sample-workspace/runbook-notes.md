# Edge Telemetry Worker Runbook

## Triage Checklist
1. Check node memory and disk utilization via ADesk Board Telemetry.
2. Run `git status` and `df -h` in Machine Shell to confirm clean workspace and free disk space.
3. Inspect `service.yaml` thresholds before approving any restart or deployment command in Jira HITL Approvals.
