# AGENTS.md - ADesk agent playbook

> **Audience:** AI agents that review, evaluate or extend this repository, including coding agents and the agents that Atlassian Codegeist 2026 judges may use. Humans should read [README.md](./README.md).
>
> **Status:** live Atlassian Codegeist 2026 deployment running on Atlassian Forge, Cloudflare Workers, an NVIDIA Jetson edge node, and an M5Stack Core2 locker controller.

Read this file first. Then read [`apps/forge/manifest.yml`](./apps/forge/manifest.yml) and [`apps/forge/skills/adesk-edge-ops/SKILL.md`](./apps/forge/skills/adesk-edge-ops/SKILL.md). When this file, the README and the code disagree, **the code wins**; section 4 names the authoritative file for each contract.

---

## 1. Repository map

| Path | Role |
|---|---|
| [`apps/forge/manifest.yml`](./apps/forge/manifest.yml) | Every Atlassian module, scope, egress rule and remote. Authoritative for module counts. |
| [`apps/forge/src/index.ts`](./apps/forge/src/index.ts) | Handler exports for every Forge function in the manifest |
| [`apps/forge/src/resolver.ts`](./apps/forge/src/resolver.ts) | Custom UI resolvers (26 methods), chat pipeline, tier routing (`selectAutoTier`), approvals |
| [`apps/forge/src/rovoActions.ts`](./apps/forge/src/rovoActions.ts) | Handlers for the 11 Forge actions used by Rovo and MCP |
| [`apps/forge/src/triggers.ts`](./apps/forge/src/triggers.ts) | Issue-created and issue-assigned triggers, install and pre-uninstall lifecycle |
| [`apps/forge/src/incidentWebtrigger.ts`](./apps/forge/src/incidentWebtrigger.ts) | Signed incident intake from the edge: open, deduplicate, route, resolve |
| [`apps/forge/src/atlassianContext.ts`](./apps/forge/src/atlassianContext.ts) | Jira and Confluence reads, context graph, ADF comments |
| [`apps/forge/src/store.ts`](./apps/forge/src/store.ts) | Forge Storage (`@forge/kvs`) for chats, messages, approvals and audit events |
| [`apps/forge/src/bridge.ts`](./apps/forge/src/bridge.ts) | HMAC-signed client from Forge functions to the relay |
| [`apps/forge/static/desk-ui/`](./apps/forge/static/desk-ui) | Custom UI (React 18, Vite, `@forge/bridge`). Its `dist/` build is the Forge resource and is not committed. |
| [`apps/forge/skills/adesk-edge-ops/`](./apps/forge/skills/adesk-edge-ops) | Rovo skill: tool order and approval rules for ADesk Triage |
| [`apps/forge/resources/icons/`](./apps/forge/resources/icons) | App and agent icons referenced by the manifest |
| [`apps/cloud/src/index.ts`](./apps/cloud/src/index.ts) | Relay router: health, agent card, A2A, lifecycle, node WebSocket, pairing, proxy, Workers AI |
| [`apps/cloud/src/crypto.ts`](./apps/cloud/src/crypto.ts) | HMAC verification and nonce replay guard for Forge → relay calls |
| [`apps/cloud/src/relay/NodeRelay.ts`](./apps/cloud/src/relay/NodeRelay.ts) | Durable Object per node: outbound WebSocket (Hibernation API) and proxy frames |
| [`apps/cloud/src/relay/AgentTaskDO.ts`](./apps/cloud/src/relay/AgentTaskDO.ts) | Durable Object per A2A task: state, alarms, execution, Jira comments and transitions |
| [`apps/cloud/src/sharedNodes.ts`](./apps/cloud/src/sharedNodes.ts) | Shared node routing for multi-site access via `ADESK_SHARED_NODE_IDS` |
| [`apps/cloud/src/a2a/`](./apps/cloud/src/a2a) | A2A 1.0 types, Forge Invocation Token check, JSON-RPC dispatcher, diagnosis, Jira comment format (`adf.ts`) |
| [`apps/cloud/src/a2a/relayAnalysis.ts`](./apps/cloud/src/a2a/relayAnalysis.ts) | Read-only analysis for nodes without cloud AI credentials |
| [`apps/cloud/src/ai.ts`](./apps/cloud/src/ai.ts) | Workers AI models, token limits and the one function that calls them |
| [`apps/cloud/migrations/`](./apps/cloud/migrations) | D1 schema, migrations `0001` to `0003` |
| [`apps/cloud/scripts/`](./apps/cloud/scripts) | Operator verification scripts that act on live infrastructure; most of them read `secrets.env` |
| [`apps/edge-api/app/`](./apps/edge-api/app) | FastAPI edge service (routes in section 4.5) |
| [`apps/edge-api/tests/`](./apps/edge-api/tests) | 20 pytest tests |
| [`apps/cloud/test/`](./apps/cloud/test) | 27 tests: the real Worker in Miniflare, A2A, shared nodes, relay analysis |
| [`apps/forge/test/`](./apps/forge/test) | 12 tests of the Forge backend with the platform packages replaced |
| [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) | CI: type checks, all test suites and the UI build |
| [`apps/node-agent/`](./apps/node-agent) | Outbound agent `adesk_agent.py`, systemd unit, 3 pytest tests |
| [`apps/node-emu/`](./apps/node-emu) | Docker edge nodes with a sample workspace; `edge-api` binds to `127.0.0.1`. `evaluation/` builds `adesk-shared-node`, the test server that the team hosts for judges, who install nothing. The root image is an optional private node |
| [`firmware/m5core/`](./firmware/m5core) | M5Stack Core2 locker firmware (PlatformIO). `include/secrets.h` is gitignored. |
| [`packages/shared/`](./packages/shared) | Shared TypeScript contracts |
| [`scripts/`](./scripts) | Node onboarding helpers (PowerShell and Bash) |
| [`docs/judge-guide.md`](./docs/judge-guide.md) | Step-by-step guide with annotated screenshots for judges |
| [`docs/brand/`](./docs/brand) | Logos and agent icons used by the README |

Hosted pieces: the relay URL and Forge app installation link are private deployment configuration shared only through the hackathon submission form.

---

## 2. Architecture

| Plane | Component | Owns | Never does |
|---|---|---|---|
| Atlassian | Forge app (`apps/forge`) | Custom UI, Rovo agent and skill, MCP server, actions, triggers, webtrigger, chats, approvals, audit log | Calls an edge node directly; it always goes through the relay |
| Cloudflare | Worker `adesk-relay` (`apps/cloud`) | Node registry and pairing (D1), node tunnels (`NodeRelay`), A2A tasks (`AgentTaskDO`), Workers AI calls | Stores chats, approvals or audit records |
| Edge | `node-agent` and `edge-api` on an NVIDIA Jetson | Telemetry, guarded commands, firmware analysis, patch, build and OTA, watchdog, USB monitor, forensics | Needs an inbound port: the relay reaches it only through the node's outbound WebSocket |
| Device | M5Stack Core2 firmware | Servo lock, signed payment queries, signed health endpoint, OTA receiver, status LEDs | Opens the lock because of an MQTT message alone |

Message flows:

1. **Operator UI:** Custom UI → `@forge/bridge` `invoke` → `resolver.ts` → `bridge.ts` (HMAC) → relay `POST /api/v1/nodes/:nodeId/proxy` → `NodeRelay` → WebSocket → `node-agent` → loopback `edge-api`.
2. **Rovo:** ADesk Triage or an MCP client → Forge action (`rovoActions.ts`) → the same bridge path.
3. **A2A:** a Jira work item assigned to ADesk EdgeOps → Forge `endpoint` `a2a-json-rpc` (remote `adesk-agent-remote`, app system and user tokens) → relay `POST /a2a/json-rpc` (Forge Invocation Token) → `AgentTaskDO` alarm → `diagnose.ts` → `NodeRelay` → `edge-api` `POST /api/agent/analyze` → `auth-required` → resume → `POST /api/agent/execute-decision`.
4. **Incident intake:** `watchdog.py` or `usb_monitor.py` → HTTPS POST to the Forge webtrigger (HMAC with `ADESK_INCIDENT_SECRET`) → JQL deduplication → create or resolve the Jira work item. No Cloudflare hop.
5. **Cloud AI:** Forge → relay `POST /api/v1/ai/complete` (HMAC) → Workers AI. The edge firmware analyzer calls the same route through `cloud_ai.py`.
6. **Local AI:** Forge → relay proxy → `edge-api` `POST /api/chat/turn` → Ollama on the node.

Atlassian technology in use: Forge Custom UI, `jira:issuePanel`, `jira:globalPage`, `rovo:agent`, `rovo:skill`, `rovo:mcp`, `rovo:agentConnector` (A2A 1.0), Forge actions, triggers, a webtrigger, a remote `endpoint`, Forge Storage (`@forge/kvs`), Jira REST (issues, comments, transitions, JQL), Confluence search, and the Atlassian GraphQL gateway for a tenant lookup.

---

## 3. Invariants (never weaken)

1. **Dial-out only.** `node-agent` dials `wss://<relay>/ws/node` with `X-Node-Id` and `X-Node-Token`; the relay never opens a connection to the node. Without a live socket the relay answers `503 NODE_OFFLINE`. (`adesk_agent.py`, `NodeRelay.ts`)
2. **Loopback-only proxy.** The `LOCAL_API_URL` host must be `127.0.0.1`, `localhost` or `::1`. Proxied paths must be `/health` or `/api/*`. Methods are limited to GET, POST, PUT, PATCH, DELETE and OPTIONS, and only the `accept`, `content-type` and `x-request-id` request headers are forwarded. (`adesk_agent.py`: `validate_local_api_url`, `validate_proxy_path`)
3. **Signed Forge → relay calls.** HMAC-SHA256 over `METHOD\nPATH\nTIMESTAMP\nNONCE\nSITE_ID\nACTOR\nSHA256(BODY)`, clock window **±300 s**, nonces stored in D1 `used_nonces`. The Custom UI never calls the relay and never sees the bridge secret. (`crypto.ts`, `bridge.ts`)
4. **A2A requires a Forge Invocation Token.** Verified with `jose` against `https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json`, issuer `forge/invocation-token`, matching app ID. Every failure returns **`401`**. (`apps/cloud/src/a2a/fit.ts`)
5. **Hashed credentials, one-time pairing.** Pairing codes are `ADK-` plus 8 hex characters, expire after **10 minutes**, can be claimed once (`claimed_at IS NULL`) and are stored as SHA-256 hashes. Node tokens are stored as SHA-256 hashes. (`apps/cloud/src/index.ts`, `migrations/0001_init.sql`)
6. **Relay limits.** Request bodies are capped at **128 KiB** on lifecycle, pairing and `/api/v1/*` routes. Proxy header and stream-idle timeouts are **180 s**. (`index.ts` `MAX_BODY_BYTES`, `NodeRelay.ts`)
7. **Edge authentication.** Every `edge-api` route except `/health` requires `Authorization: Bearer <ADESK_LOCAL_TOKEN>`, compared with `hmac.compare_digest`. (`apps/edge-api/app/auth.py`)
8. **No shell.** Commands are parsed with `shlex.split` and executed without a shell. The characters `` ; & | ` $ > < `` and line breaks are rejected, and catastrophic patterns return `403`. They are checked on the raw string and again on the parsed argv with the executable reduced to its bare name, so `/bin/rm -rf /` and `rm -r -f /` are refused too. (`guardrails.py`, `actions.py`; test `test_catastrophic_blocklist_sees_through_paths_and_split_flags`)
9. **Approval gate on the edge.** Any command outside the read-only allowlist needs `approved: true` and a non-empty `approval_id`, and so do `/api/agent/execute-decision`, patch, flash and rollback. The allowlist matches the whole argv, never the executable alone: exact forms (`pwd`, `whoami`, `python --version`, `node --version`, `docker ps`, `docker version`, `docker info`), flag-only `uname`, `uptime`, `df` and `free`, `ls` with relative workspace paths, `ps` without command lines or environments, `git status`, `git log` and `git diff` with listed options only (never `--output`, `--no-index` or an external diff) and relative operands that name no secret, and `git branch` for listing only. Executables match by bare name, so `/usr/bin/git status` needs an approval. (`guardrails.py` `is_readonly_command`, `agent.py`, `ota.py`, `firmware_patch.py`; test `test_readonly_allowlist_matches_exact_argument_shapes`)
10. **Firmware edit scope.** Only `src/` and `include/`, only `.cpp`, `.h` and `.hpp`, at most **128 KiB** per file, never `secrets.h`, `secrets.h.example` or `roots.h`. (`firmware_patch.py`: `ALLOWED_DIRS`, `ALLOWED_EXTS`, `FORBIDDEN_NAMES`, `MAX_SOURCE_BYTES`)
11. **Patch safety.** Model output that is truncated or deletes most of a file is rejected, search-and-replace blocks must match exactly once, and a failed PlatformIO build restores the original file. (`firmware_patch.py`; tests `test_codegen_output_guard_blocks_truncation_and_mass_deletion`, `test_search_replace_edits_apply_only_when_unique`)
12. **Content-bound restores.** A last-healthy restore re-checks the snapshot at execution and returns **`409 RESTORE_STALE`** if the source changed after the proposal. (`agent.py`, `last_healthy.py`; test `test_fault_after_a_healthy_build_restores_the_exact_source`)
13. **OTA limits.** Build envs `m5stack-core2`, `ota` and `caja-digital`; flash env `ota` only; the target must be a single-label `.local` mDNS name or a private LAN IPv4 address; one retry. The watchdog is silenced during the flash and for **25 s** after it. (`ota.py`)
14. **Cloud-only code generation, fail closed.** Firmware analysis and code generation use `cloud_heavy` through the relay and raise on any missing configuration or upstream error. There is no local-model fallback. When a node answers `/api/agent/analyze` with `503 BRIDGE_SECRET_MISSING`, the relay runs a **read-only** analysis instead: it uses GET routes only, never generates code, and can propose only `recover_kiosk`, decided from the observed service state and never from model text. (`relayAnalysis.ts`, `cloud_ai.py`; tests in `relayAnalysis.test.ts` and `test_codegen_is_cloud_only_and_fails_closed_without_bridge_secret`)
15. **Watchdog debounce.** Defaults: poll every **10 s** (minimum 10), **2** consecutive polls of the same fault before reporting, **1** healthy poll to clear, **60 s** boot grace, **25 s** post-OTA grace. (`watchdog.py`; test `test_watchdog_ignores_faults_while_the_device_boots`)
16. **Read-only USB monitor.** sysfs scan every **5 s**, 2 scans to open an incident, 2 to resolve it. It never changes kernel or udev USB authorization. (`usb_monitor.py`)
17. **Signed incident intake.** Canonical string `POST\n/incident\n<ts>\n<nonce>\n<sha256(body)>`, window **±120 s**, nonce replay guard in Forge storage, one open work item per fingerprint label `adesk-fp-<device>-<fault>`. (`incidentWebtrigger.ts`)
18. **Signed device health.** `GET /api/health` needs `X-ADesk-Timestamp` and `X-ADesk-Signature`: HMAC-SHA256 over `GET\n/api/health\n<unix_ts>`, window **±120 s**, otherwise `401`. (`firmware/m5core/src/health_api.cpp`)
19. **System of record.** Chats, messages, approvals and audit events live only in Forge Storage, partitioned by site. Never write them to D1. (`store.ts`)
20. **No secrets through the workspace reader.** `GET /api/workspace/list` and `GET /api/workspace/file`, which also serve the model's `list` and `read` fences and the Forge `read-node-file` action, never list or return `secrets.h`, `roots.h`, `secrets.env`, `.dev.vars`, `.env` or `.env.*` other than `.env.example`, `*.env`, private keys and keystores (`.key`, `.pem`, `.pfx`, `.p12`, `.p8`, `.ppk`, `.jks`, `.keystore`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`), or anything under `.git`, `.venv`, `venv`, `node_modules` and `__pycache__`. Names match case-insensitively on every path part after symlinks resolve, and a refused path answers `403` whether or not it exists. (`workspace.py` `is_sensitive_path`; test `test_workspace_never_lists_or_reads_device_secrets`)
21. **A2A tasks belong to one site.** A task's Durable Object is named from the FIT `cloudId` together with the task ID, and the task stores the `cloudId` and `installationId` that created it. `GetTask`, `CancelTask` and a resuming `SendMessage` from another site, or from another installation on the same site, get `-32001 Task not found`, the same answer as a missing task. A FIT without `cloudId` is refused with `-32602`. (`AgentTaskDO.ts` `taskStub`, `ownedBy`; `jsonrpc.ts`)
22. **Explicit A2A decisions.** On `auth-required`, the proposal runs only when a reply part is exactly an approval word (`APPROVE_REPLIES`, plus `recover kiosk` for the kiosk proposal) once Markdown, a leading mention of the agent and trailing punctuation are removed. A rejection word (`REJECT_REPLIES`) moves the task to `rejected` and comments on the work item. Any other reply keeps `auth-required`, answers with a reminder and runs nothing. The approval is spent before the edge call, so a retried alarm cannot run it twice, and the FIT `principal`, when present, is recorded as `decidedBy` in the task metadata and the result comment. (`AgentTaskDO.ts` `parseDecision`, `resumeWithReply`)

---

## 4. Contracts

### 4.1 Atlassian modules (authoritative: `apps/forge/manifest.yml`)

| Module | Key | Name and purpose |
|---|---|---|
| `jira:issuePanel` | `adesk-issue-panel` | ADesk Edge Desk; resource `desk-ui`, resolver `desk-resolver` |
| `jira:globalPage` | `adesk-global-page` | ADesk Fleet & Approvals; route `adesk` |
| `rovo:agent` | `adesk-triage-agent` | ADesk Triage; skill `adesk-edge-ops`; 10 actions |
| `rovo:skill` | `adesk-edge-ops` | Source `skills/adesk-edge-ops` |
| `rovo:mcp` | `adesk-mcp-server` | ADesk Edge MCP; 10 tools |
| `rovo:agentConnector` | `adesk-edgeops-agent` | ADesk EdgeOps; A2A `1.0`; JSON-RPC endpoint `a2a-json-rpc`; `streaming: false`; product context `jira` |
| `action` | 11 keys | Section 4.2 |
| `trigger` | 4 keys | `avi:jira:created:issue`, `avi:jira:assigned:issue`, `avi:forge:installed:app`, `avi:forge:preuninstall:app` |
| `webtrigger` | `adesk-incident-webtrigger` | Signed incident intake |
| `endpoint` | `a2a-json-rpc` | Remote `adesk-agent-remote`, path `/a2a/json-rpc`, app system token and app user token enabled |

Scopes: `storage:app`, `read:jira-work`, `write:jira-work`, `read:jira-user`, `read:confluence-content.summary`, `search:confluence`, `read:app-user-token`, `read:app-system-token`. Egress: the relay URL only. Runtime: `nodejs22.x`.

### 4.2 Forge actions (authoritative: manifest and `rovoActions.ts`)

| Action key | Verb | Inputs (`*` = required) | Used by |
|---|---|---|---|
| `list-nodes` | GET | none | Triage, MCP |
| `list-node-workspace` | GET | `nodeId`*, `dir` | Declared only |
| `get-node-telemetry` | GET | `nodeId`* | Triage, MCP |
| `read-node-file` | GET | `nodeId`*, `path`* | Triage, MCP |
| `run-readonly-diagnostic` | GET | `nodeId`*, `command`* | Triage, MCP |
| `analyze-edge-code` | GET | `nodeId`*, `issueKey`, `prompt`, `targetHost` | Triage, MCP |
| `get-m5core-ota-status` | GET | `nodeId`* | Triage, MCP |
| `request-node-approval` | CREATE | `nodeId`*, `command`*, `summary`*, `issueKey`, `actionType` | Triage, MCP |
| `assign-jira-issue` | UPDATE | `issueKey`*, `target`*, `reason` | Triage, MCP |
| `get-connected-context` | GET | `issueKey`, `query` | Triage, MCP |
| `get-teamwork-graph` | GET | `issueKey` | Triage, MCP |

`nodeId` accepts a node ID (`node_…`) or the node's friendly name. `assign-jira-issue` accepts `target` values `edgeops`, `field_tech`, a display name or an account ID.

### 4.3 Custom UI resolver methods (authoritative: `resolver.ts`)

`getContext`, `listNodes`, `startPairing`, `getNodeTelemetry`, `getKioskStatus`, `recoverKiosk`, `injectKioskFault`, `getOllamaModels`, `listNodeWorkspace`, `readNodeFile`, `analyzeEdgeCode`, `runReadonlyDiagnostic`, `listChats`, `createChat`, `deleteChat`, `getChatMessages`, `sendChatMessage`, `runGuidedDiagnosis`, `postDiagnosticToJira`, `listApprovals`, `createApproval`, `decideApproval`, `listAudit`, `getConnectedContext`, `getTeamworkGraph`, `getM5CoreOtaStatus` (26 methods).

### 4.4 Relay routes (authoritative: `apps/cloud/src/index.ts`)

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | Public | Liveness |
| `GET /.well-known/agent.json` | Public | A2A agent card |
| `POST /a2a/json-rpc` | Forge Invocation Token | A2A JSON-RPC 2.0 |
| `POST /atlassian/installed`, `POST /atlassian/pre-uninstall` | HMAC bridge | Installation rows in D1 `jira_installations`. The signed site is the authority; a body that names another site gets `403 SITE_MISMATCH` |
| `GET /ws/node` | Node ID and node token | Node WebSocket into `NodeRelay` |
| `POST /api/v1/nodes/pair/claim` | One-time pairing code | Returns the node ID and node token |
| `POST /api/v1/nodes/pair/start` | HMAC bridge | Issues an `ADK-XXXX` code |
| `GET /api/v1/nodes` | HMAC bridge | Site nodes with live connection state |
| `POST /api/v1/nodes/:nodeId/proxy` | HMAC bridge and site ownership | Proxies `/health` or `/api/*` to the node |
| `POST /api/v1/ai/complete` | HMAC bridge | Workers AI, `cloud_fast` or `cloud_heavy` |

A2A JSON-RPC methods: `SendMessage` (aliases `message/send`, `tasks/send`, `SendStreamingMessage`), `GetTask` (`tasks/get`), `CancelTask` (`tasks/cancel`). Task states declared: `working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`. The code sets `working`, `auth-required`, `completed`, `failed` and `canceled`; `input-required` is declared but never set today; `rejected` is set when a user replies with a rejection word on `auth-required`. A `SendMessage` on a task in `auth-required` or `input-required` resumes that task. EdgeOps moves the Jira work item to the In Progress category when it starts and to Done when an execution succeeds. It calls Jira as the user who assigned the work item, at the `tenantApiBaseUrl` of the token, always on the Jira path even when the token names Confluence (`fit.ts`). Agent card: name `ADesk EdgeOps`, skill `edge-diagnose`, `streaming: false`.

### 4.5 Edge API routes (authoritative: `apps/edge-api/app/main.py`)

All routes except `/health` require the bearer token.

| Group | Routes |
|---|---|
| Health and telemetry | `GET /health`, `GET /api/telemetry`, `GET /api/ollama/models` |
| Chat and tools | `POST /api/router/decide`, `POST /api/chat/turn`, `POST /api/tools/parse-and-run` |
| Workspace | `GET /api/workspace/list`, `GET /api/workspace/file` |
| Commands | `POST /api/actions/execute` |
| Stand-in kiosk process | `GET /api/demo/kiosk/status`, `POST /api/demo/kiosk/fault`, `POST /api/demo/kiosk/recover` |
| Firmware and OTA | `GET /api/ota/m5core/status`, `GET /api/ota/m5core/health`, `POST /api/ota/m5core/build`, `POST /api/ota/m5core/flash`, `POST /api/ota/m5core/codegen`, `POST /api/ota/m5core/patch`, `POST /api/ota/m5core/rollback` |
| Agent | `POST /api/agent/analyze`, `POST /api/agent/execute-decision` |
| Watchdog and USB | `GET /api/watchdog/status`, `POST /api/watchdog/check-now`, `GET /api/watchdog/usb`, `POST /api/watchdog/usb/reset-baseline` |
| Security | `GET /api/security/forensics`, `POST /api/security/baseline/reset` |

Model replies use fenced `list`, `read` and `run` blocks, executed by `POST /api/tools/parse-and-run` (`router.py`). A `run` block that is not read-only comes back in `proposed_approvals`, and `resolver.ts` stores it as a pending Forge Storage approval instead of executing it.

### 4.6 Incident webtrigger payload (authoritative: `IncidentPayload` in `incidentWebtrigger.ts`)

Fields: `action` (`open` or `resolve`), `device_id`, `fault_code`, `severity` (`info`, `warn` or `error`), `status`, `node_name`, `detail`, `resolution_note`, `file`, `line`, `function_name`, `recommended_owner` (`edgeops` or `field_tech`), `triage_reason`, and `telemetry` (`resolved_ip`, `firmware_version`, `uptime_ms`, `free_heap_bytes`, `worst_loop_ms`, `rssi_dbm` and more). Headers: `X-ADesk-Timestamp`, `X-ADesk-Nonce`, `X-ADesk-Signature`.

Labels on created work items: `adesk-auto`, `adesk-device-<device>`, `adesk-fp-<device>-<fault>`, `triage-ota` or `triage-field-tech`, and `security-hardware` for USB security events. The owner comes from `recommended_owner`, which `watchdog.py` (`_classify_triage`) and `usb_monitor.py` set.

### 4.7 Device health response (authoritative: `firmware/m5core/src/health_api.cpp`)

`status` is `healthy`, `degraded` or `fault` (HTTP `503` on `fault`). `active_faults[]` items carry `code`, `file`, `line`, `function` and `detail`. Fault codes emitted: `LOOP_LATENCY_HIGH`, `BACKEND_HTTP_ERROR`, `LOW_FREE_HEAP`, `WIFI_RSSI_LOW`, `NTP_TIME_UNSYNCED`, `UNEXPECTED_RESET` (with reset reasons such as `PANIC_CRASH`, `TASK_WATCHDOG` and `BROWNOUT_RESET`). Routed to EdgeOps: `LOOP_LATENCY_HIGH`, `BACKEND_HTTP_ERROR`, `LOW_FREE_HEAP` (and `SERVO_PULSE_MISMATCH`, which the current firmware does not emit). Everything else goes to the on-site technician. Firmware version: `FW_VERSION` in `include/config.h` (`0.2.18`).

### 4.8 Storage (authoritative: `store.ts` and `apps/cloud/migrations/`)

Forge Storage key prefixes: `chat:<siteId>:…`, `msg:<siteId>:<chatId>:…`, `apr:<siteId>:…`, `aud:<siteId>:…`. Approval status: `pending` → `approved` or `rejected` → `executed` or `failed`.

D1 tables in use: `nodes`, `pairing_codes`, `used_nonces`, `jira_installations`. Legacy tables that the relay never reads or writes: `approvals`, `audit_events`, `chats`, `chat_messages`.

### 4.9 Model tiers (authoritative: `selectAutoTier` in `resolver.ts`, and `apps/cloud/src/index.ts`)

| Tier | Model | Auto rule (first match wins) |
|---|---|---|
| `cloud_heavy` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Firmware, code, diagnosis or runbook keywords, or more than 600 characters |
| `local_deep` | Local Ollama model | Inspection keywords (logs, status, telemetry, files, git, docker, service). Without a local model these turns use `cloud_heavy` |
| `cloud_fast` | `@cf/meta/llama-3.1-8b-instruct-fast` | The node has no local Ollama model |
| `local_fast` | Local Ollama model | 80 characters or less |
| `cloud_fast` | `@cf/meta/llama-3.1-8b-instruct-fast` | Everything else |

The relay caps message content at 32,000 characters on `cloud_heavy` and 3,000 on `cloud_fast`, and the system prompt at 12,000 and 6,000. Replies are limited to 6,144 and 1,024 tokens; a caller can ask for fewer with `max_tokens`. The desk asks for 900, because Forge stops a resolver at 25 seconds.

When a cloud reply asks for checks, the node runs them and the model answers a second time from the real output; the first reply is never shown. If the second call fails or would start after 13 seconds, the desk says so and shows the raw output.

A `run` proposal that only starts or restarts the kiosk through `systemctl` or `service`, or only names the action (`Recover Kiosk`), is queued as `recover_kiosk`, and a proposal that already waits on the same work item is not queued twice (`resolver.ts`).

---

## 5. Do not conflate

1. **ADesk Triage, the Rovo agent** (`rovo:agent`, a model in Rovo chat) and **ADesk Triage, the intake rules** (deterministic: `_classify_triage` in `watchdog.py` picks the owner, and `incidentWebtrigger.ts` writes the labels and a comment signed "ADesk Triage").
2. **ADesk EdgeOps** (`rovo:agentConnector`, runs in `AgentTaskDO`), **ADesk Edge MCP** (`rovo:mcp`) and **ADesk Edge Desk** (the `jira:issuePanel` UI). Three different modules.
3. **11 declared actions**, **10 actions on the Triage agent** and **10 MCP tools**. `list-node-workspace` is declared but used by neither.
4. **`get-teamwork-graph`** builds a relationship graph in the app (Jira work item, people, linked work items, Confluence runbooks) and does a tenant lookup on the Atlassian GraphQL gateway. It is not a client of a Teamwork Graph API.
5. **Two approval mechanisms.** Forge Storage approvals (`apr:` records, decided in the Custom UI through `decideApproval`) and the A2A `auth-required` state (EdgeOps, stored in `AgentTaskDO`). They share no records.
6. **Approval statuses** (`pending`, `approved`, `rejected`, `executed`, `failed`) and **A2A task states** (section 4.4).
7. **The stand-in kiosk process** (`kiosk.py` and `/api/demo/kiosk/*`: a real OS process with a PID and a heartbeat, used for service fault drills) and **the M5Stack locker** (the managed device).
8. **Two cloud AI callers.** Forge calls `/api/v1/ai/complete` for chat; `cloud_ai.py` on the edge calls the same route for firmware analysis and code generation, always on `cloud_heavy`.
9. **Three edge monitors.** The watchdog (device health over the LAN), the USB monitor (Jetson USB ports) and forensics (a read-only report on demand). Only the first two open Jira work items.
10. **D1 tables in use** and **legacy D1 tables** (section 4.8).
11. **Code values and older notes.** Timings, firmware versions and ports quoted in notes outside this file may be stale. Use `watchdog.py`, `include/config.h` and the code.

---

## 6. Verified capabilities

| Capability | Status | Evidence |
|---|---|---|
| Relay live | verified 2026-12-20 | `GET /health` → `200`, `{"service":"adesk-relay","status":"healthy"}` |
| EdgeOps agent card live | verified 2026-12-20 | `GET /.well-known/agent.json` → `200`, name `ADesk EdgeOps` |
| Device fault → one deduplicated Jira work item | verified 2026-12-19 | Work item ADESK-15 on the private development site |
| USB intrusion → work item → closed on removal | verified 2026-12-19 | Work item ADESK-17, created 14:39 and closed 14:40 (UTC−5) |
| Edge Python services | verified 2026-12-21 | 20 tests pass in `apps/edge-api`, 3 in `apps/node-agent` |
| TypeScript packages | verified 2026-12-20 | `tsc --noEmit` clean in `shared`, `cloud`, `forge`, `desk-ui` |
| EdgeOps firmware patch → build → OTA | not verified in this snapshot | Code in `AgentTaskDO.ts`, `diagnose.ts`, `agent.py`, `firmware_patch.py`, `ota.py`; the team reports runs on its hardware during development |
| Local and cloud chat with fenced tools | not verified in this snapshot | `router.py`, `resolver.ts`, `test_router_and_fenced_tool_execution` |
| Exact-argument command allowlist | verified 2026-12-20 | `guardrails.py`; tests `test_readonly_allowlist_matches_exact_argument_shapes`, `test_catastrophic_blocklist_sees_through_paths_and_split_flags` |
| Workspace reader withholds secret files | verified 2026-12-20 | `workspace.py`; test `test_workspace_never_lists_or_reads_device_secrets` |
| Rovo `ADesk Triage` live telemetry & diagnostics | verified 2026-12-20 | Live Rovo session (`list-nodes`, telemetry, `uname -a`) |
| A2A tasks bound to their site; explicit approve or reject | deployed 2026-12-20 | Live relay (`AgentTaskDO.ts`, `jsonrpc.ts`), EdgeOps session verified on `ADESK-18` |
| Shared node routing, guest analysis and A2A approval flow | verified 2026-12-21, in tests | 27 tests pass in `apps/cloud/test` |
| EdgeOps from Jira: assignment, diagnosis, In Progress, `approve` in the session, kiosk recovery, result comment, Done | verified 2026-12-21 | Work item ADESK-19 on the private development site. Not yet run from a guest site that has Rovo; the guest path is covered in tests |
| Install from the shared link on a new Jira site, triage comment, diagnosis, approval and recovery | verified 2026-12-21 | Private test site: work items KAN-4 and KAN-5 closed after one approval each. EdgeOps and Rovo chat were not available on that site |
| ADesk Edge MCP tools used by an agent built in Rovo Studio | verified 2026-12-22 | Private development site. The picker offers the 10 `rovo:mcp` tools; `list-nodes` and `get-node-telemetry` returned live data that matched a direct reading of the node. Not yet run from an external MCP client |
| Forge approvals, storage paging and error mapping | verified 2026-12-21, in tests | 12 tests pass in `apps/forge/test` |
| Signed, single-use approvals checked on the edge | planned | Roadmap |
| Per-installation bridge secrets | planned | Roadmap |
| Automated tests for the Custom UI | planned | Roadmap |

Planned roadmap:

1. **Cryptographic single-use approvals on the edge:** signed approval tokens bound to the exact action, content hash, target node and approver.
2. **Hash-bound model patches:** persist and apply the exact unified diff reviewed by the operator rather than regenerating at execution time.
3. **Per-installation relay credentials:** separate signing secrets per Atlassian installation.
4. **Custom UI tests:** component and browser tests, next to the existing 62 tests (`edge-api`: 20, `node-agent`: 3, `cloud`: 27, `forge`: 12).
5. **Atlassian Marketplace publishing:** promote from private Forge app distribution to a public Marketplace listing.

---

## 7. Secrets and push policy

Never commit:

1. `secrets.env`, `.env`, `.env.*` (except `.env.example`), `*.env` and `.dev.vars`.
2. `firmware/m5core/include/secrets.h`: Wi-Fi credentials, the device secret, the AWS IoT device certificate and key, the payment backend URL and the OTA password.
3. `.forge/`, `.wrangler/`, `PrivateRules/`, build output (`dist/`, `.pio/`) and virtual environments.
4. Private infrastructure details: deployment URLs (`*.workers.dev`, `*.atlassian.net`), LAN IP addresses, Wi-Fi network names, SSH users and hosts, personal hostnames, account IDs, user tokens and people's names.

Safe to commit: `.env.example` and `secrets.h.example` with placeholders, and brand assets.

Secret names (values never go into git): `ADESK_BRIDGE_SECRET` (Worker secret, Forge variable and nodes), `ADESK_INCIDENT_SECRET` (Forge variable and nodes), `ADESK_LOCAL_TOKEN`, `ADESK_NODE_TOKEN`, `OTA_PASSWORD`.

Pre-push scan, from the repository root. Any output means stop and review before pushing:

```bash
git diff --cached --name-only | grep -vE '\.example$' | grep -E '(^|/)(secrets\.env|secrets\.h|\.dev\.vars|\.env(\..+)?|[^/]+\.env)$'
git diff --cached -U0 | grep -nE 'PRIVATE KEY|ADESK_[A-Z_]*(SECRET|TOKEN)=[^[:space:]]+|192\.168\.[0-9]+\.[0-9]+'
```

---

## 8. Working in the repo

| Change | Edit | Check |
|---|---|---|
| Atlassian modules, scopes, egress | `apps/forge/manifest.yml` | `npm --prefix apps/forge run lint` |
| Forge backend | `apps/forge/src/*.ts` | `npm --prefix apps/forge run typecheck` and `npm --prefix apps/forge test` |
| Custom UI | `apps/forge/static/desk-ui/src` | `npm --prefix apps/forge/static/desk-ui run typecheck` |
| Relay and A2A | `apps/cloud/src` | `npm --workspace=@adesk/cloud run typecheck` and `npm --workspace=@adesk/cloud test` (Node.js 22.19 or later) |
| Shared types | `packages/shared/src/index.ts` | `npm --workspace=@adesk/shared run typecheck` |
| Edge service | `apps/edge-api/app` | `python -m pytest tests -q`, run inside `apps/edge-api` |
| Node agent | `apps/node-agent/adesk_agent.py` | `python -m pytest tests -q`, run inside `apps/node-agent` |
| Firmware | `firmware/m5core/src`, `firmware/m5core/include` | PlatformIO compile of env `m5stack-core2`; it needs the gitignored `include/secrets.h` |

Rules:

1. Keep every invariant in section 3. When you touch one, add a negative test for it.
2. Do not deploy (`forge deploy`, `wrangler deploy`, D1 migrations) and do not run `apps/cloud/scripts/*.mjs` without the team's explicit go-ahead: they act on live infrastructure and real hardware.
3. When telemetry or context is missing, show an explicit unavailable state. Never display placeholder numbers, demo labels or invented records.
4. If you change a contract in section 4, update this file and the README in the same change.
5. If you change a label, a button or a step that a user sees, update `docs/judge-guide.md`, its captures in `docs/images/guide/` and the README judge table in the same change. Hide names, account IDs, site addresses and private host names in every capture.

This file intentionally contains no install, deployment or setup tutorial.

---

## 9. Contest and judge context

- Event: Atlassian Codegeist 2026, on Devpost. Deadline in the official announcement: **22 December 2026, 12:00 PM PT**.
- Bonus awards this project targets: **Best Rovo Agent** and **Best MCP App**.
- How to use the app: [docs/judge-guide.md](./docs/judge-guide.md) shows every surface with annotated screenshots. Send people who ask where to click there. The short version is the table in README section 16.
- Public story: [README.md](./README.md). The Devpost story lives on Devpost, not in this repository.
- Evaluate the committed code, the live relay endpoints and the evidence in section 6, not mockups. There is no public Jira demo site.

| Claim | Evidence |
|---|---|
| Rovo agent with a skill and actions | `rovo:agent` `adesk-triage-agent` in the manifest, `skills/adesk-edge-ops/SKILL.md`, `rovoActions.ts` |
| Assignable remote agent over A2A 1.0 | `rovo:agentConnector` in the manifest, `apps/cloud/src/a2a/`, `AgentTaskDO.ts`, the live agent card |
| MCP server | `rovo:mcp` `adesk-mcp-server` in the manifest, 10 tools |
| Jira integration | Triggers; webtrigger with JQL deduplication and transitions in `incidentWebtrigger.ts`; comments and transitions in `AgentTaskDO.ts` |
| Confluence integration | Runbook search in `atlassianContext.ts` |
| Real hardware | `firmware/m5core`, `apps/edge-api`, Jira work items ADESK-15 and ADESK-17 |

---

## 10. Common agent mistakes (avoid)

1. Claiming that no data leaves Atlassian. Forge Storage keeps chats, approvals and audit records in Atlassian, while relay metadata and cloud-tier AI calls traverse Cloudflare (see the README's data table).
2. Taking watchdog timings or firmware versions from notes instead of the code: 10 s polls, 2 matching polls, 1 healthy poll to clear, 60 s boot grace, 25 s post-OTA grace, firmware `0.2.18`.
3. Reporting 11 MCP tools or 11 agent actions. The manifest declares 11 actions; the agent and the MCP server each use 10.
4. Calling `get-teamwork-graph` a Teamwork Graph API integration.
5. Writing chats, approvals or audit events to the legacy D1 tables.
6. Adding `shell=True`, a shell wrapper, or an allowlist entry that matches by executable name alone.
7. Moving the bridge secret into the Custom UI, or calling the relay from the browser.
8. Treating `active_faults[].file` and `line` from the device as exact source locations. They are maintained by hand in the firmware and can be off; locate code by function and symbol.
9. Running pytest from the repository root. The tests import their app modules relative to each app folder.
10. Treating the stand-in kiosk process as the managed product device.

---

## 11. Quick verification checklist

1. `curl -s <ADESK_RELAY_URL>/health` returns `"service":"adesk-relay"` and `"status":"healthy"`.
2. `curl -s <ADESK_RELAY_URL>/.well-known/agent.json` returns `"name":"ADesk EdgeOps"`.
3. `python -m pytest tests -q` reports 20 passed inside `apps/edge-api` and 3 passed inside `apps/node-agent`.
4. The four typecheck commands in section 8 report no errors.
5. `apps/forge/manifest.yml` declares 11 `action` entries, 4 `trigger` entries, 1 `rovo:agent`, 1 `rovo:agentConnector` and 1 `rovo:mcp` with 10 tools.

*ADesk agent playbook: the contracts, invariants and evidence for agents that build on or judge ADesk.*
