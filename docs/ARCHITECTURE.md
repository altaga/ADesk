# ADesk architecture

This page describes how the parts of ADesk fit together. For diagrams and photos, read the [README](../README.md#4-how-it-works). For exact contracts and limits, read [AGENTS.md](../AGENTS.md).

## 1. Planes

| Plane | Code | Responsibility |
|---|---|---|
| **Atlassian Forge** | [`apps/forge`](../apps/forge) | Jira issue panel and global page, the ADesk Triage Rovo agent and its skill, the ADesk Edge MCP server, Forge actions, Jira triggers, the signed incident webtrigger, and storage for chats, approvals and the audit log |
| **Cloudflare relay** | [`apps/cloud`](../apps/cloud) | Node pairing and registry in D1, one `NodeRelay` Durable Object per node, one `AgentTaskDO` per ADesk EdgeOps task, and access to Workers AI |
| **Edge node** | [`apps/edge-api`](../apps/edge-api), [`apps/node-agent`](../apps/node-agent) | On an NVIDIA Jetson: telemetry, guarded commands, firmware analysis, patch, build and OTA, watchdog, USB monitor and forensics |
| **Device** | [`firmware/m5core`](../firmware/m5core) | M5Stack Core2 locker controller: servo lock, signed health endpoint, OTA receiver and status LEDs |

Judges use `adesk-shared-node`, the shared evaluation node: a test server that the team hosts, already connected to every site that installs ADesk. It is a Linux container built from [`apps/node-emu/evaluation`](../apps/node-emu/evaluation), with the same edge services as the Jetson and no device attached. Judges install nothing on their side. A team can also run its own private node in Docker with [`apps/node-emu`](../apps/node-emu).

## 2. Message flows

| Flow | Route |
|---|---|
| Operator in Jira | Custom UI → Forge resolver → relay → node WebSocket → `node-agent` → `edge-api` |
| Rovo or MCP client | Forge action → relay → node WebSocket → `node-agent` → `edge-api` |
| ADesk EdgeOps | Jira assignment → Forge remote endpoint → relay (A2A 1.0) → `AgentTaskDO` → node → comment and transition in Jira |
| Device or USB incident | Watchdog or USB monitor → Forge webtrigger → Jira work item. This flow does not use the relay |
| Cloud model | Forge or the edge → relay → Workers AI |
| Local model | Forge → relay → node → Ollama |

## 3. How each connection is protected

| Connection | Protection |
|---|---|
| Forge → relay | HMAC-SHA256 over method, path, timestamp, nonce, site, actor and body hash. ±300 s window, and each nonce works once |
| Jira → ADesk EdgeOps | Forge Invocation Token verified against Atlassian's public keys. A task belongs to the site and installation that created it |
| Node → relay | Outbound WebSocket with a node ID and token. The relay stores only the SHA-256 hash of the token. Without a connection it answers `503 NODE_OFFLINE` |
| `node-agent` → `edge-api` | Loopback only, limited to `/health` and `/api/*`. A bearer token is required on every route except `/health` |
| Edge → Jira webtrigger | HMAC-SHA256 with a nonce. ±120 s window |
| Edge → device health | HMAC-SHA256 over method, path and timestamp. ±120 s window |

The edge site needs no inbound port.

## 4. Human approval

- Read-only commands run only when the whole command matches an exact allowlist. Commands never use a shell.
- Any other permitted command, and every patch, flash and rollback, needs an approval. Catastrophic commands are refused with `403`.
- In the desk, a person decides on an approval stored in Forge Storage.
- In an ADesk EdgeOps session, the task waits in `auth-required`. Only an explicit approval runs the proposal, an explicit rejection ends it, and any other reply runs nothing.

## 5. Where data is stored

| Data | Location |
|---|---|
| Chats, messages, approvals and audit events | Forge Storage (`@forge/kvs`), partitioned by site |
| Node registry, installation records, hashed tokens and pairing codes, used nonces | Cloudflare D1 |
| ADesk EdgeOps task state, including the task text and the token used to post its result in Jira | Cloudflare Durable Object storage |
| Firmware sources, last-healthy snapshot and USB baseline | The edge node |

The relay passes node traffic through without storing it. Cloud-tier prompts, which can include Jira, Confluence and telemetry context, go to Workers AI. The full table is in [What leaves Atlassian](../README.md#14-what-leaves-atlassian), and the [privacy policy](../PRIVACY.md) covers the same data.

## 6. User interface

The Custom UI in [`apps/forge/static/desk-ui`](../apps/forge/static/desk-ui) uses React 18, Vite and `@forge/bridge`, with design tokens in OKLCH. It shows explicit loading, empty, unavailable and error states. Brand assets are in [`docs/brand`](./brand).
