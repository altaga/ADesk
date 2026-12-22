<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/adesk-logo-dark.svg">
    <img alt="ADesk" src="./docs/brand/adesk-logo.svg" width="420">
  </picture>
</p>

# ADesk: give your edge devices a seat on the Jira team

**ADesk is an Atlassian Forge app that lets physical devices open their own Jira work items, lets two Rovo agents diagnose them against the real firmware on an edge node, and stops for a person in Jira before it patches and reflashes a device.**

> [!NOTE]
> **Atlassian Codegeist 2026 entry.** Running live on real hardware: an NVIDIA Jetson edge node, an M5Stack Core2 locker controller, a Cloudflare Worker relay, and a live Atlassian Jira site.

Humans: this README. AI agents: read [AGENTS.md](./AGENTS.md).

**Fast links**

- **EVERY ATLASSIAN MODULE:** [apps/forge/manifest.yml](./apps/forge/manifest.yml)
- **ARCHITECTURE:** [How it works](#4-how-it-works)
- **CODE MAP:** [Repository map](#17-code-map)
- **JUDGES, START HERE:** [Step-by-step guide with pictures](./docs/judge-guide.md), from the installation to the Rovo agents
- **JUDGES, TRY IT:** [Ten-minute walkthrough on your own Jira site, no hardware needed](#try-it-on-your-own-site)
- **JUDGES, JUMP TO YOUR AWARD:** [Rovo agent and MCP mapping](#16-for-codegeist-judges)
- **VERIFY EVERY CLAIM:** [Evidence table](#15-evidence-you-can-check)
- **FOR AI AGENTS:** [AGENTS.md](./AGENTS.md)

> [!TIP]
> Live evaluation endpoints and app installation links are shared privately with Codegeist judges via the submission form.

## 1. The 30-second version

A locker controller in the field starts failing its calls to the payment backend. Usually that ends in a phone call, a site visit or a log nobody reads. With ADesk, the device reports the fault itself, Jira gets **one** work item for it, an agent reads the real firmware on the edge node and proposes a fix, and a person answers in Jira before anything is flashed.

```text
1  The M5Stack Core2 reports a fault on its signed /api/health endpoint
2  The Jetson watchdog confirms it twice and signs an incident to a Forge webtrigger
3  Forge opens one Jira work item per device and fault, and labels the owner
4  A person assigns the work item to ADesk EdgeOps, the A2A remote agent
5  EdgeOps reads live health and the real firmware, previews a diff, and stops
6  A person answers on the work item; then patch → PlatformIO build → wireless OTA
7  EdgeOps posts the result and moves the work item to Done
```

**The one-minute test.** After reading this, you should be able to say: *"ADesk turns a device fault into one Jira work item, lets an agent diagnose it against the real firmware, and waits for a person before it reflashes the device."* You should not say *"ADesk lets an AI reflash devices on its own"* or *"ADesk is a remote shell inside Jira."*

**Devices report. Agents diagnose. People decide.**

## 2. What is actually running

ADesk runs on real parts: a Cloudflare Worker that is live right now, an NVIDIA Jetson on our bench, and an M5Stack Core2 locker controller wired to a servo lock. The clearest proof is in Jira itself. On **19 December 2026**, ADesk opened and closed this work item on our development site on its own:

| Time (UTC−5) | What happened in ADESK-17 | Done by |
|---|---|---|
| 14:39 | A USB storage device (Sony, `054c:02a5`) is plugged into the Jetson. Two 5-second scans later, the USB monitor signs an `open` incident. | Jetson USB monitor |
| 14:39 | The webtrigger checks the HMAC and the nonce, finds no open duplicate with JQL, and creates the work item with the `security-hardware` and `triage-field-tech` labels. | Forge webtrigger |
| 14:39 | Triage rules assign it to the on-site technician and explain why in a comment. It stays in To Do until the technician starts it. | ADesk Triage rules |
| 14:40 | The device is unplugged. Two clean scans later, the monitor signs `resolve`, and Forge comments the verified removal and moves the work item to **Done**. | Jetson and Forge |

<p align="center">
  <img src="./docs/images/jira-adesk-17-usb-autoresolve.png" alt="Live Jira work item ADESK-17 opened on unauthorized USB insertion and auto-resolved to Done by ADesk Watchdog" width="880"><br>
  <em>Live Jira work item <strong>ADESK-17</strong>: opened automatically when an unauthorized USB storage device was plugged into <code>kratos-jetson</code>, tagged <code>security-hardware</code> and <code>triage-field-tech</code>, then verified and closed to <strong>Done</strong> automatically on removal.</em>
</p>

That ticket came straight from a real physical event: plugging an unregistered Sony 16 GB USB stick directly into the Jetson enclosure on our bench.

<p align="center">
  <img src="./docs/images/hardware-jetson-usb-tamper.jpg" alt="Hands plugging an unauthorized Sony 16 GB USB stick into the blue-enclosed NVIDIA Jetson edge node" width="680"><br>
  <em>The exact physical USB intrusion that triggered <strong>ADESK-17</strong>: an unregistered Sony 16 GB flash drive (<code>054c:02a5</code>) inserted into the <code>kratos-jetson</code> enclosure.</em>
</p>

The firmware path enters Jira the same way. **ADESK-15** was opened the same day when the M5Stack Core2 reported `BACKEND_HTTP_ERROR`: the watchdog confirmed it, Forge created one work item labelled `triage-ota`, and the triage comment pointed it to ADesk EdgeOps, which later completed remediation to **Done**.

<p align="center">
  <img src="./docs/images/jira-adesk-15-firmware-fault.png" alt="Live Jira work item ADESK-15 showing M5Stack Core2 BACKEND_HTTP_ERROR telemetry, triage-ota label, and ADesk EdgeOps OTA session" width="880"><br>
  <em>Live Jira work item <strong>ADESK-15</strong>: opened from the signed M5Stack Core2 health report (<code>HTTP 401</code>, <code>worst_loop=20 ms</code>, <code>RSSI=-41 dBm</code>, <code>free_heap=128928 B</code>), tagged <code>triage-ota</code>, with the completed <strong>ADesk EdgeOps</strong> OTA remediation session attached.</em>
</p>

## 3. Why this matters

Devices fail where nobody is watching, they can be tampered with through a free USB port, and the people who own the fix already work in Atlassian tools. Three numbers make that concrete:

| Figure | Source | Why it matters here |
|---|---|---|
| About **$1.4 trillion** a year lost to unplanned downtime, **11%** of revenue at the world's 500 largest companies | Siemens, *The True Cost of Downtime 2024* [[1]](#18-references) | Every hour between a fault and a fix has a price |
| **51%** of malware designed to spread via USB, up from 9% in 2019 | Honeywell, *2024 USB Threat Report* [[2]](#18-references) | An edge box in a store or a plant has open USB ports |
| **300,000+** Atlassian customers | Atlassian [[3]](#18-references) | The teams that own these incidents already work in Jira |

**Who it is for.** ADesk is for teams that keep physical devices running in many places: self-service kiosks, payment terminals, vending machines, lockers, industrial equipment and venue hardware. The device we run it on today is a paid locker. It is entered in **Apps for Specialized Industries**.

An alert can tell a team that something broke. It cannot read the firmware, propose a change, wait for the person who owns that change, flash it and show that the device recovered. **ADesk closes that loop inside Jira.**

## 4. How it works

ADesk has three planes. **Atlassian Forge** holds everything people see and decide: Jira panels, Rovo agents, the approval queue and the audit log. A **Cloudflare Worker** is a thin relay that the edge node dials out to, and the **edge node**, an NVIDIA Jetson, runs everything that touches the device.

<p align="center">
  <img src="./docs/images/architecture-diagram.png" alt="ADesk three-plane dial-out architecture across Atlassian Cloud, Cloudflare Relay, and Edge Site" width="760"><br>
  <em>ADesk's three-plane architecture: governance and HITL approvals stay in Atlassian Cloud, the Cloudflare Worker holds outbound node WebSockets and A2A task state, and the edge site never opens an inbound port.</em>
</p>

Two design choices shape the rest. The node only **dials out**: `node-agent` keeps one outbound WebSocket to its own Durable Object, and the relay answers `NODE_OFFLINE` when that socket is gone. The watchdog reports incidents **straight to a Forge webtrigger**, so a device fault reaches Jira even when nobody has an ADesk page open.

## 5. Two Rovo agents with different jobs

ADesk ships two agents on purpose. One decides **who owns** a problem. The other carries firmware changes to the device, and it stops before doing so.

| | <img src="./docs/brand/adesk-triage-512.png" width="64" alt="ADesk Triage icon"><br>**ADesk Triage** | <img src="./docs/brand/adesk-edgeops-512.png" width="64" alt="ADesk EdgeOps icon"><br>**ADesk EdgeOps** |
|---|---|---|
| Atlassian module | `rovo:agent` with the `adesk-edge-ops` skill | `rovo:agentConnector`, A2A 1.0 over JSON-RPC |
| Where it runs | Rovo, through 10 Forge actions | Cloudflare `AgentTaskDO`, working through the Jetson |
| What it decides | Who owns the work item: EdgeOps for firmware faults, the on-site technician for physical, network and USB events | The root cause and the proposed change, shown as a diff |
| What it cannot do | Flash a device: it has no flash tool, and its two state-changing tools only assign a work item or queue an approval for a person | Run its proposal before a person answers on the work item |

Triage also runs as plain rules at intake: when an incident arrives, its fault code decides the owner label and the first comment, so routing never waits for a model. Both agents are published natively across Jira and Rovo surfaces in Atlassian Studio, with dedicated chat, editor, automation and work-item hooks.

<p align="center">
  <img src="./docs/images/atlassian-studio-agents.png" alt="Atlassian Studio showing ADesk Triage and ADesk EdgeOps configured across Rovo Chat, Editor, Automation, and Work Items" width="880"><br>
  <em>Atlassian Studio surfaces for <strong>ADesk Triage</strong> and <strong>ADesk EdgeOps</strong>: active across Rovo Chat, Editor, Automation and Jira Work Items.</em>
</p>

In Rovo chat, operators can ask **ADesk Triage** to enumerate connected edge nodes across the relay and inspect each board's platform and live tunnel status before deciding where to route an incident.

<p align="center">
  <img src="./docs/images/rovo-adesk-triage-nodes.png" alt="Rovo ADesk Triage listing live edge nodes adesk-shared-node, kratos-jetson, and adesk-local-node inside Jira" width="880"><br>
  <em>Live Rovo <strong>ADesk Triage</strong> response inside Jira listing connected edge nodes (<code>adesk-shared-node</code> Online, <code>kratos-jetson</code> Online, <code>adesk-local-node</code> Offline) via Forge actions.</em>
</p>

From the same conversation, **ADesk Triage** pulls real CPU, memory, disk and uptime telemetry and runs exact allowlisted read-only diagnostics such as `uname -a` over the outbound tunnel — returning live kernel output straight into Rovo.

<p align="center">
  <img src="./docs/images/rovo-adesk-triage-telemetry.png" alt="Rovo ADesk Triage displaying live CPU, RAM, disk telemetry and uname -a diagnostic output from adesk-shared-node" width="880"><br>
  <em>Live telemetry and read-only <code>uname -a</code> output collected from <code>adesk-shared-node</code> directly inside Jira Rovo chat.</em>
</p>

## 6. One incident, end to end

The sequence below is the whole firmware path. ADESK-15 shows its first four steps on our site, and the rest is the EdgeOps run as the code performs it. Each arrow is a call in the code, and the files are listed in the [code map](#17-code-map).

<p align="center">
  <img src="./docs/images/incident-sequence.png" alt="ADesk end-to-end sequence diagram from signed M5Core2 fault through watchdog, webtrigger, Jira, EdgeOps A2A, diff approval, and wireless OTA" width="740"><br>
  <em>Complete firmware incident sequence: signed device fault → debounced watchdog → deduplicated Jira work item → EdgeOps A2A diagnosis → explicit Jira approval → backup, PlatformIO build and wireless OTA.</em>
</p>

Three timers keep this from flooding Jira. The watchdog polls every **10 seconds** and needs **2 matching polls** before it reports, it ignores faults during the first **60 seconds** after the device boots, and it stays silent during any OTA plus a **25-second** grace period. Fingerprint labels such as `adesk-fp-<device>-<fault>` let the webtrigger keep **one open work item per device and fault**.

## 7. The repair: diff first, then one answer

EdgeOps never writes firmware blind. On the Jetson, `analyze` reads the device's live signed health, picks the firmware files that match the fault and the work item, and sends focused excerpts to the cloud model through the relay. Its file list leaves out `secrets.h` and `roots.h`, so they are neither sent to the model nor edited, and the answer comes back as a decision plus a **unified diff preview**.

<p align="center">
  <img src="./docs/images/edgeops-state-machine.png" alt="ADesk EdgeOps A2A explicit human-in-the-loop state machine diagram showing working, auth-required, approve, reject, canceled, completed, and failed states" width="700"><br>
  <em>ADesk EdgeOps explicit HITL state machine: execution runs only after an explicit <strong>approve</strong> reply; an explicit <strong>reject</strong> ends the task in <code>rejected</code>, and ambiguous replies keep it paused in <code>auth-required</code>.</em>
</p>

When a fault appears after a source change, EdgeOps does not ask the model to invent a fix. The watchdog keeps a snapshot of the sources that were running while the device was last healthy, and the proposal is to **restore that exact content**. If the file changes between the proposal and the answer, the Jetson refuses with `409 RESTORE_STALE` and asks for a new diagnosis.

<p align="center">
  <img src="./docs/images/edgeops-a2a-session.png" alt="Live ADesk EdgeOps A2A Agent session on ADESK-18 showing inspected firmware files and live kratos-jetson posture" width="880"><br>
  <em>Live <strong>ADesk EdgeOps</strong> A2A session inside Jira work item <strong>ADESK-18</strong>: real firmware inspection (<code>src/net.cpp</code>, <code>include/net.h</code>, <code>src/health_api.cpp</code>), live Jetson telemetry and explicit decision output.</em>
</p>

For model-written changes, a guard rejects output that is truncated or that deletes most of a file, and search-and-replace edits apply only when they match exactly once. After the answer, one call runs the chain: apply the patch with a backup, build with **PlatformIO** (the original file comes back if the build fails), then push over Wi-Fi with `espota`, retrying once.

Below is the live **ADESK-15** repair captured on the Jira mobile app from our 19 December 2026 bench recording — diagnosis, single atomic approval prompt, and wireless OTA flash applying the exact one-line separator fix:

<table align="center">
  <tr>
    <td align="center"><img src="./docs/images/mobile-ota-1-analysis.png" alt="Jira mobile showing ADesk EdgeOps diagnosing ADESK-15 src/device_api.cpp drift" width="235"><br><sub><strong>1. Diagnose</strong> · detects drift in <code>src/device_api.cpp</code></sub></td>
    <td align="center"><img src="./docs/images/mobile-ota-2-approval.png" alt="Jira mobile showing single approval required atomic OTA pipeline for ADESK-15" width="235"><br><sub><strong>2. Gate</strong> · single atomic approval &amp; diff preview</sub></td>
    <td align="center"><img src="./docs/images/mobile-ota-3-applied.png" alt="Jira mobile showing Repair applied to the device after Approve with exact 1-line diff" width="235"><br><sub><strong>3. Flash</strong> · built &amp; OTA-flashed after <code>Approve</code></sub></td>
  </tr>
</table>

## 8. Inside Jira: the operator desk

Not every fix goes through an agent. The Custom UI gives operators the same capabilities by hand, in two Jira surfaces built with **React 18** and `@forge/bridge`, next to Rovo chat:

| Surface | Forge module | What the operator does there |
|---|---|---|
| **ADesk Edge Desk** | `jira:issuePanel` | Sees board, service and approval status for the work item, runs a diagnosis, chats with the node, approves or rejects queued changes, posts evidence to Jira |
| **ADesk Fleet & Approvals** | `jira:globalPage`, route `adesk` | Pairs nodes with one-time `ADK-XXXX` codes that expire in 10 minutes, and manages chats, the approval queue and the audit log |
| **Rovo chat** | `rovo:agent` | Asks ADesk Triage to triage a work item, inspect a node or match the work item with Confluence runbooks |

The issue panel follows each incident through five stages, **Observe → Decide → Authorize → Execute → Audit**. Chats, approvals and audit events live in **Forge Storage (`@forge/kvs`)**, partitioned by site, and each approval moves from `pending` to `approved` or `rejected`, then to `executed` or `failed`.

<p align="center">
  <img src="./docs/images/rovo-adesk-triage-card.png" alt="ADesk Triage Rovo agent welcome card inside Jira with suggested triage, telemetry, and Confluence runbook actions" width="760"><br>
  <em>Inside Jira, <strong>ADesk Triage</strong> opens right beside the board with one-click prompts for connected telemetry, Confluence runbooks and incident ownership routing.</em>
</p>

## 9. Rovo skill, actions and the MCP server

ADesk Triage and **ADesk Edge MCP** (`rovo:mcp`) share one set of Forge actions. The manifest declares **11 actions**: the agent uses 10 of them, guided by the `adesk-edge-ops` Rovo skill, and the MCP server exposes the same 10 as tools.

| Purpose | Actions | Verb in the manifest |
|---|---|---|
| Fleet | `list-nodes` | GET |
| Inspect a node | `get-node-telemetry`, `read-node-file`, and `list-node-workspace` (declared only) | GET |
| Diagnose | `run-readonly-diagnostic`, `analyze-edge-code`, `get-m5core-ota-status` | GET |
| Atlassian context | `get-connected-context`, `get-teamwork-graph` | GET |
| Act | `request-node-approval`, `assign-jira-issue` | CREATE, UPDATE |

**Using the MCP server.** All 10 actions are exposed as tools through `rovo:mcp`, so other agents can reuse them:

- **In Rovo:** create an agent in Rovo Studio and add the ADesk tools to it. We ran this on 22 December 2026: a new agent with only two of the tools listed the nodes and returned the live telemetry of the test server. [See the steps](./docs/judge-guide.md#10-use-the-mcp-tools-in-your-own-rovo-agent).
- **In an external MCP client:** Atlassian keeps this access off by default. A site admin turns it on with **Enable tools** in the ADesk details under **Connected apps**, then each user signs in and approves access. Atlassian documents the endpoint and the steps in its [`rovo:mcp` tutorial](https://developer.atlassian.com/platform/forge/build-a-hello-world-rovo-mcp/).

None of these tools flashes a device. A change to a node goes to the approval queue for a person.

`get-teamwork-graph` needs a precise description. It builds a relationship graph inside the app from the Jira work item (its people and linked work items) and the matching Confluence runbooks, and it confirms the site through the Atlassian GraphQL gateway. It does not call a separate Teamwork Graph API.

<p align="center">
  <img src="./docs/images/rovo-mcp-actions.png" alt="Diagram showing ADesk Triage Rovo agent and ADesk Edge MCP sharing 8 read-only GET actions and 2 HITL CREATE/UPDATE actions" width="700"><br>
  <em>Both <strong>ADesk Triage</strong> and <strong>ADesk Edge MCP</strong> share the exact same 10 Forge actions: 8 read-only inspections and 2 HITL actions with no direct firmware-flash tool.</em>
</p>

## 10. Hybrid AI: local when it can, cloud when it must

Chat turns pick a model tier automatically, and the operator can pin one in the composer:

| Tier | Runs on | Model | Picked for |
|---|---|---|---|
| `local_fast` | Jetson, Ollama | The node's local model | Short turns of 80 characters or less |
| `local_deep` | Jetson, Ollama | The node's local model | Inspection: logs, status, telemetry, files, git |
| `cloud_fast` | Workers AI | `@cf/meta/llama-3.1-8b-instruct-fast` | Other turns, and nodes without a local model |
| `cloud_heavy` | Workers AI | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Diagnosis, code, firmware, runbooks, prompts over 600 characters, and inspection on nodes without a local model |

Models answer with fenced `list`, `read` and `run` blocks. When a node is selected, the edge runs the read-only ones the chat shows them as tool steps, and the model writes its answer from their real output, while a `run` that would change something becomes a **pending approval** instead of running. Firmware analysis always uses `cloud_heavy` and **fails closed**: without the relay or the model, there is no silent fallback to a smaller one.

<p align="center">
  <img src="./docs/images/hybrid-ai-router.png" alt="Diagram of selectAutoTier routing across cloud_heavy Llama 3.3 70B, local_deep Ollama, local_fast Ollama, and cloud_fast Llama 3.1 8B" width="720"><br>
  <em>Deterministic tier selection in <code>selectAutoTier()</code>: firmware analysis always routes to <code>cloud_heavy</code> (fail-closed), while routine board inspection stays local on Jetson Ollama.</em>
</p>

## 11. The device: a paid locker on an M5Stack Core2

The managed device is the controller of a paid locker. Its servo lock opens only when a **signed query** to the payment backend returns a paid opening. An AWS IoT MQTT message can tell the box to ask, but it never opens anything by itself. Below is the real **M5Stack Core2** on the locker door moving from fault (`signature rejected`, red LED heartbeat) through wireless OTA (`Updating 27%`) back to healthy operation alongside Jira:

<table align="center">
  <tr>
    <td align="center"><img src="./docs/images/hardware-m5core-fault.jpg" alt="M5Stack Core2 mounted on locker showing signature rejected fault with red side LED heartbeat" width="250"><br><sub><strong>1. Fault</strong> · <code>signature rejected</code> + red LED</sub></td>
    <td align="center"><img src="./docs/images/hardware-m5core-ota.jpg" alt="M5Stack Core2 displaying Updating 27% progress bar during wireless OTA flash" width="250"><br><sub><strong>2. Wireless OTA</strong> · <code>Updating 27%</code></sub></td>
    <td align="center"><img src="./docs/images/hardware-m5core-recovered.jpg" alt="Jira mobile ADESK-15 next to the recovered healthy M5Stack Core2 controller" width="250"><br><sub><strong>3. Recovered</strong> · healthy beside Jira</sub></td>
  </tr>
</table>

Five hardware and cloud components split responsibility cleanly across the locker, the bench node and the relay:

| Part | Role in ADesk |
|---|---|
| **NVIDIA Jetson** | Edge node: `edge-api`, `node-agent`, the watchdog, the USB monitor and the PlatformIO toolchain |
| **M5Stack Core2** (ESP32) | Locker controller: touch UI, Wi-Fi, signed `/api/health`, wireless OTA |
| **Servo lock** on Port A | The latch, moved 1° every 35 ms between two calibrated angles |
| **10 SK6812 LEDs** | Status bar: yellow heartbeat during OTA, red heartbeat on a fault, off when healthy |
| **Cloudflare Worker** | Relay, node pairing, A2A task host and Workers AI access |

The health endpoint is the contract between the box and ADesk. A request needs a timestamp within **±120 seconds** and an HMAC-SHA256 signature over the method, path and timestamp, or it gets `401`. The answer is `healthy`, `degraded` or `fault` (HTTP `503`) with structured fault codes, and the watchdog and the USB monitor turn each code into an owner:

| Fault code | Meaning | Routed to |
|---|---|---|
| `LOOP_LATENCY_HIGH` | The main loop is running slow | ADesk EdgeOps |
| `BACKEND_HTTP_ERROR` | Calls to the payment backend fail | ADesk EdgeOps |
| `LOW_FREE_HEAP` | Free memory is low | ADesk EdgeOps |
| `WIFI_RSSI_LOW`, `NTP_TIME_UNSYNCED` | Weak Wi-Fi or an unsynced clock | On-site technician |
| `UNEXPECTED_RESET` | The board restarted after a panic, a watchdog reset or a brownout | On-site technician |
| `USB_UNAUTHORIZED_<VID>_<PID>` | An unknown USB device on the Jetson | On-site technician |

**Prior work.** The locker firmware started as the controller of our earlier **Pasele** paid-locker project. For ADesk we added the signed health endpoint and the LED status bar, and the Jetson-side repair pipeline treats that firmware as a real product it has to keep running.

<p align="center">
  <img src="./docs/images/device-triage-routing.png" alt="Diagram showing M5Stack Core2 signed /api/health polled by Jetson Watchdog and USB monitor, deterministically routing firmware faults to EdgeOps and physical/USB faults to field tech" width="740"><br>
  <em>Deterministic triage before any model runs: firmware and runtime faults route to <strong>ADesk EdgeOps</strong> (<code>triage-ota</code>), while RF, clock, reset and USB events route to an on-site technician (<code>triage-field-tech</code>).</em>
</p>

## 12. Safety: what the code enforces

These rules live in code paths, not in prompts. The first group guards the boundaries between the planes:

| Boundary | How it is checked | Limits |
|---|---|---|
| Forge → relay | HMAC-SHA256 over method, path, timestamp, nonce, site, actor and body hash, with nonces kept in D1 | ±300 s window, a replayed nonce is rejected |
| Jira → EdgeOps | Forge Invocation Token verified against Atlassian's JWKS | `401` on any failure |
| Node → relay | Node ID plus a token stored only as a SHA-256 hash, issued from a one-time `ADK-XXXX` pairing code | Pairing codes expire after 10 minutes |
| Edge → Jira | HMAC-SHA256 webtrigger with a nonce replay guard in Forge storage | ±120 s window |
| Relay → edge | Outbound WebSocket only, with proxied paths limited to `/health` and `/api/*` on loopback | 128 KiB request body cap |

On the node, `node-agent` forwards requests only to `edge-api` on loopback, and `edge-api` checks a bearer token in constant time on every route except `/health`. Commands are split with `shlex` and run **without a shell**:

| Rule | Where | What it does |
|---|---|---|
| No shell | `guardrails.py`, `actions.py` | Rejects shell metacharacters and chaining, and never invokes a shell |
| Blocklist | `guardrails.py` | Refuses `sudo`, `mkfs`, `dd if=`, `rm -rf /`, fork bombs and power commands with `403` |
| Read-only allowlist | `guardrails.py` | Lets exact argument shapes for commands such as `uname`, `uptime`, `df`, `free`, `ls`, `ps` and read-only `git` and `docker` subcommands run without approval |
| Approval gate | `guardrails.py`, `agent.py`, `ota.py`, `firmware_patch.py` | Requires `approved: true` and an `approval_id` for any other command, and for every patch, flash or rollback |
| Firmware scope | `firmware_patch.py` | Edits only `.cpp`, `.h` and `.hpp` files in `src/` and `include/`, up to 128 KiB each, and never `secrets.h` or `roots.h` |

These checks are enforced in edge code before any command or firmware edit runs.

<p align="center">
  <img src="./docs/images/security-boundaries.png" alt="Four-gate enforcement pipeline diagram showing HMAC Forge-to-Relay bridge, JWKS FIT A2A verification, outbound WebSocket tunnel, and loopback Edge API guardrails" width="740"><br>
  <em>Four independent enforcement gates: signed bridge requests, JWKS-verified A2A invocations, dial-out-only hashed node tokens, and loopback <code>shlex</code> guardrails with strict secret exclusion.</em>
</p>

## 13. Capabilities and roadmap

Every capability below reflects what is running live or built and verified in this repository.

| Capability | Status | Evidence |
|---|---|---|
| Device fault → one deduplicated Jira work item | Live | ADESK-15, [`watchdog.py`](./apps/edge-api/app/watchdog.py), [`incidentWebtrigger.ts`](./apps/forge/src/incidentWebtrigger.ts) |
| USB intrusion → work item → closed on removal | Live | ADESK-17, [`usb_monitor.py`](./apps/edge-api/app/usb_monitor.py) |
| Rovo `ADesk Triage` live telemetry & read-only diagnostics | Live | Verified live in Jira Rovo (`list-nodes`, telemetry, `uname -a`) |
| EdgeOps diagnosis over A2A 1.0 | Live | ADESK-18, [`diagnose.ts`](./apps/cloud/src/a2a/diagnose.ts), [`agent.py`](./apps/edge-api/app/agent.py), live agent card |
| Patch, PlatformIO build and wireless OTA after an explicit **approve** | Built | [`AgentTaskDO.ts`](./apps/cloud/src/relay/AgentTaskDO.ts), [`firmware_patch.py`](./apps/edge-api/app/firmware_patch.py), [`ota.py`](./apps/edge-api/app/ota.py), guard and restore tests |
| Local and cloud chat with fenced tools | Built | [`router.py`](./apps/edge-api/app/router.py), [`resolver.ts`](./apps/forge/src/resolver.ts), router test |

### Roadmap

- **Cryptographic single-use approvals on the edge:** signed approval tokens bound to the exact action, payload hash, target node and approver, verified on-device before execution.
- **Per-installation relay credentials:** dedicated relay signing keys per Atlassian installation for full multi-tenant isolation.
- **Custom UI tests:** component and browser tests for the operator desk, next to the existing tests for the relay, A2A, the Forge backend and the edge services.
- **Atlassian Marketplace distribution:** package ADesk as a public Marketplace listing for instant self-serve installs.

## 14. What leaves Atlassian

ADesk keeps decisions in Atlassian, but it is not a closed box. This is every place data goes:

| Data | Where it goes | Leaves Atlassian? |
|---|---|---|
| Chats, messages, approvals, audit log | Forge Storage (`@forge/kvs`), per site | No |
| Node registry, hashed tokens, pairing codes, nonces | Cloudflare D1 | Yes, metadata only |
| A2A task state, including the task text and the token Jira sends to post results | Cloudflare Durable Object storage | Yes |
| Requests to a node and its replies, including local-model chat turns | Through the relay to the Jetson | Yes |
| Cloud-tier prompts with Jira, Confluence or telemetry context, and firmware excerpts | Workers AI, through the relay | Yes |

The relay passes node traffic through without storing it, and only cloud-tier turns and code or incident analysis reach Workers AI. For a node without cloud AI credentials, such as the shared evaluation node, the relay itself reads the telemetry, service state and up to three workspace files that the analysis needs, through the same read-only routes. Device health, firmware sources and the USB baseline live on the Jetson; incidents send their fields to Jira.

## 15. Evidence you can check

The live endpoints and Jira records below were verified on **19 and 20 December 2026**, and the test suites on **21 December 2026**. Live deployment URLs and installation links are provided privately to judges through the submission form.

| Check | Result |
|---|---|
| Relay `/health` *(private form link)* | `200`, service `adesk-relay`, status `healthy` |
| EdgeOps `/.well-known/agent.json` *(private form link)* | `200`, agent `ADesk EdgeOps`, skill `edge-diagnose` |
| Edge API tests in [`apps/edge-api/tests`](./apps/edge-api/tests) | 20 passed |
| Node agent tests in [`apps/node-agent/tests`](./apps/node-agent/tests) | 3 passed |
| Relay and A2A tests in [`apps/cloud/test`](./apps/cloud/test), against the real Worker in a local `workerd` | 27 passed |
| Forge backend tests in [`apps/forge/test`](./apps/forge/test) | 12 passed |
| `tsc --noEmit` in `shared`, `cloud`, `forge` and `desk-ui` | No errors |
| MCP tools in an agent built in Rovo Studio, 22 December 2026 | The 10 tools are offered. `list-nodes` and `get-node-telemetry` returned live data that matched a direct reading of the node |
| Jira records on our development site | ADESK-17 opened and closed by ADesk, ADESK-15 opened by ADesk, both on 19 December 2026 |

The edge tests cover authentication, path safety, the approval gate, fenced tools, the cloud-only code generator, the patch guards, the OTA guards, forensics, last-healthy restores and the watchdog's boot grace. The agent tests cover the loopback-only and path-allowlist rules. The relay tests walk the path of a site that never paired a node: it sees only the shared node, gets a diagnosis, approves once through A2A and sees the work item reach Done, while private nodes, firmware routes, replays and foreign tokens are refused.

<p align="center">
  <img src="./docs/images/jira-adesk-all-work.png" alt="Live Jira ADesk Edge Ops work item list showing ADESK-15 Done, ADESK-17 Done, and ADESK-18 assigned to ADesk EdgeOps" width="820"><br>
  <em>Live <strong>ADesk Edge Ops</strong> work queue in Jira: <strong>ADESK-15</strong> (firmware fault, <strong>Done</strong>), <strong>ADESK-17</strong> (USB tamper, auto-closed to <strong>Done</strong>), and <strong>ADESK-18</strong> (assigned to <strong>ADesk EdgeOps</strong>).</em>
</p>

On mobile, the same physical USB intrusion delivers push alerts straight from Jira, attaches a read-only forensics summary to **ADESK-17**, and resolves both incidents onto the **Done** column automatically:

<table align="center">
  <tr>
    <td align="center"><img src="./docs/images/mobile-usb-1-notifications.png" alt="Real Jira mobile push notifications generated by ADesk for ADESK-17" width="235"><br><sub><strong>Push alerts</strong> · opened, assigned &amp; commented</sub></td>
    <td align="center"><img src="./docs/images/mobile-usb-2-forensics.png" alt="Jira mobile showing ADesk EdgeOps security forensics analysis for ADESK-17 Sony USB 054c:02a5" width="235"><br><sub><strong>Forensics</strong> · USB <code>054c:02a5</code> read-only report</sub></td>
    <td align="center"><img src="./docs/images/mobile-usb-3-done-board.png" alt="Jira mobile Board DONE column showing both ADESK-15 and ADESK-17 closed" width="235"><br><sub><strong>Board</strong> · both incidents verified &amp; <strong>Done</strong></sub></td>
  </tr>
</table>

## 16. For Codegeist judges

### Why ADesk belongs in Atlassian

| Atlassian capability | What it does in ADesk |
|---|---|
| **Forge** | Hosts the app, its storage, the triggers and the signed incident intake |
| **Jira** | Holds the life of each incident: one work item per device and fault, its owner, comments and status |
| **Jira mobile** | Lets a person answer ADesk EdgeOps and follow the incident from a phone |
| **Rovo** | Gives operators a conversation with the fleet through ADesk Triage |
| **Assignable agents** | Let a person assign an incident to ADesk EdgeOps like to a teammate |
| **MCP** | Offers the 10 edge operations as tools for other agents |
| **Confluence** | Supplies the runbooks that match an incident |

### Try it on your own site

**[Open the step-by-step guide with pictures](./docs/judge-guide.md).** It marks every button to select, from the installation to the Rovo agents. This table is the short version.

You need a Jira Cloud site where you can install apps, and the installation link from the submission form. You do not need hardware or Docker.

**The test server is already running.** Judges do not install Docker, a server or a device. ADesk comes connected to a test server that our team hosts, `adesk-shared-node`, and it appears in the panel as soon as you install the app.

| Machine | What it is | Who uses it |
|---|---|---|
| **`adesk-shared-node`** | The judges' test server: a Linux container that our team hosts and keeps on. It runs the same `edge-api` and `node-agent` as our Jetson | Every judge, with no setup |
| **NVIDIA Jetson and M5Stack Core2** | The physical hardware on our bench | Our team. It is the hardware in the photos, captures and firmware repairs |
| **Your own node** | Optional. A Docker container on your own computer, paired with your site | Anyone who wants a private node |

| Step | Do this | You should see |
|---|---|---|
| 1 | Install ADesk and wait for *Installation successful*, which can take about a minute. Then create a work item such as *Edge kiosk at the front desk stopped answering* | A triage comment from ADesk with the node's live readings |
| 2 | On the work item, select the apps icon next to the title, then **ADesk Edge Desk**. Allow access if Jira asks. The first load can take about 20 seconds | The board is `ONLINE` and named as a shared evaluation node |
| 3 | Select **Inject Fault** | A real process stops on the node, and Kiosk changes to `STOPPED` |
| 4 | Select **Diagnose**, then scroll down in the panel | A brief written from the live state of the node |
| 5 | Under **Pending HITL Approvals**, select **Approve & Run** on *Restart the kiosk service*, then refresh the page | Kiosk returns to `RUNNING`, Jira gets an audit comment, and the work item moves to Done |
| 6 | In **Shell & Files**, run `uname -a`, then `touch note.txt` | The first runs at once. The second waits in **HITL** until you approve it |
| 7 | *Needs Rovo.* Repeat steps 1 to 3 with a new work item, select the **Agents** icon next to its title and choose **ADesk EdgeOps** (or set it as the assignee), wait for its proposal, and reply `approve` | The remote agent diagnoses, waits for you, restarts the service, comments the result and moves the work item to Done |
| 8 | *Needs Rovo.* In Rovo chat, ask **ADesk Triage** *Which edge nodes are online, and how is each one doing?* | Live nodes and telemetry through Forge actions |

If the kiosk is already stopped at step 2, another judge left it that way: go on from step 4.

**Rovo on new sites.** Steps 1 to 6 do not need Rovo. Steps 7 and 8 need Rovo to be active, and Atlassian does not always activate it on a newly created site. If the top bar has no Rovo button, or **ADesk EdgeOps** is missing from the assignee list, use a site that already has Rovo. If you activate Rovo after you install ADesk, reinstall ADesk so that its agents register ([ROVO-1239](https://jira.atlassian.com/browse/ROVO-1239)).

These captures come from a new Jira site that installed ADesk with the same link:

<p align="center">
  <img src="./docs/images/judge-1-install.png" alt="Atlassian install dialog reporting Installation successful for ADesk on Jira" width="620"><br>
  <sub><strong>Step 1.</strong> ADesk installed from the link in the submission form</sub>
</p>

<p align="center">
  <img src="./docs/images/judge-2-open-panel.png" alt="Apps menu next to the Jira work item title with ADesk Edge Desk" width="520"><br>
  <sub><strong>Step 2.</strong> The apps icon next to the title opens ADesk Edge Desk</sub>
</p>

<table>
  <tr>
    <td align="center" valign="top"><img src="./docs/images/judge-3-fault.png" alt="ADesk Edge Desk with the board ONLINE, the kiosk STOPPED and one approval pending" width="400"><br><sub><strong>Step 3.</strong> The kiosk process is stopped and an approval waits</sub></td>
    <td align="center" valign="top"><img src="./docs/images/judge-4-diagnosis.png" alt="ADesk diagnosis with live CPU, memory, disk, uptime and kiosk state from the shared node" width="400"><br><sub><strong>Step 4.</strong> The brief quotes the live state of the node</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" valign="top"><img src="./docs/images/judge-triage-comment.png" alt="ADesk comment on the new Jira work item with node evidence, finding and next step" width="400"><br><sub>ADesk comments its evidence on every new work item</sub></td>
    <td align="center" valign="top"><img src="./docs/images/judge-approval.png" alt="HITL tab with one pending approval, Restart the kiosk service, and its Approve and Reject buttons" width="400"><br><sub>The same approval in the <strong>HITL</strong> tab, where you can add a rationale</sub></td>
  </tr>
</table>

<p align="center">
  <img src="./docs/images/judge-5-recovered.png" alt="Jira work item in Done with the board ONLINE and the kiosk RUNNING after the approval" width="820"><br>
  <sub><strong>Step 5.</strong> One approval later, the kiosk runs and Jira moved the work item to Done</sub>
</p>

The two agents, on a Jira site with Rovo:

<table>
  <tr>
    <td align="center" valign="top"><img src="./docs/images/judge-edgeops-result.png" alt="ADesk EdgeOps session reporting Kiosk service recovered after the approval" width="400"><br><sub><strong>Step 7.</strong> ADesk EdgeOps reports the recovery after <code>approve</code></sub></td>
    <td align="center" valign="top"><img src="./docs/images/judge-rovo-triage.png" alt="Rovo chat answer from ADesk Triage with the live state of the shared evaluation node" width="400"><br><sub><strong>Step 8.</strong> ADesk Triage answers with the live state of the shared node</sub></td>
  </tr>
</table>

**What is real on the test server.** **Inject Fault** stops a running process, and an approval starts it again. The telemetry, command output and process state come from that node when you ask for them. To reset the node when the process is stopped, select **Recover** in the panel. The firmware and USB incidents need the physical device, so they are shown in the photos, captures and Jira records of [section 2](#2-what-is-actually-running) and [section 7](#7-the-repair-diff-first-then-one-answer).

The test server has no device attached, so firmware patches and OTA are refused there and run only on nodes paired with your own site.

*Optional, not needed for judging:* to run a private node in Docker on your own computer, open **ADesk Fleet & Approvals**, select **Pair New Board** and run the command it shows.

### Bonus awards

Codegeist 2026 has bonus awards for specific Atlassian technology. ADesk is built around two of them:

| Bonus award | What ADesk uses | Where to verify |
|---|---|---|
| **Best Rovo Agent** | `rovo:agent` ADesk Triage with the `adesk-edge-ops` skill, and `rovo:agentConnector` ADesk EdgeOps on A2A 1.0 | [manifest](./apps/forge/manifest.yml), [`AgentTaskDO.ts`](./apps/cloud/src/relay/AgentTaskDO.ts) *(live links provided privately to judges)* |
| **Best MCP App** | `rovo:mcp` ADesk Edge MCP, 10 tools backed by Forge actions | [manifest](./apps/forge/manifest.yml), [`rovoActions.ts`](./apps/forge/src/rovoActions.ts) |

Beyond those two, ADesk uses Jira in depth (an issue panel, a global page, issue-created and issue-assigned triggers, a webtrigger, JQL deduplication and workflow transitions) and Confluence for runbook search. [AGENTS.md](./AGENTS.md) maps each claim to a file for judges' agents.

## 17. Code map

The repository follows the three planes from [How it works](#4-how-it-works), starting with the Atlassian and cloud side:

| Path | Role |
|---|---|
| [`apps/forge`](./apps/forge) | Forge app: manifest, resolvers, Rovo actions, triggers, incident webtrigger |
| [`apps/forge/static/desk-ui`](./apps/forge/static/desk-ui) | Custom UI in React 18 and Vite, with OKLCH design tokens |
| [`apps/forge/skills/adesk-edge-ops`](./apps/forge/skills/adesk-edge-ops) | Rovo skill used by ADesk Triage |
| [`apps/cloud`](./apps/cloud) | Cloudflare Worker relay, `NodeRelay` and `AgentTaskDO`, the A2A endpoint, D1 migrations |
| [`packages/shared`](./packages/shared) | Shared TypeScript contracts |

The relay stays thin on purpose: it routes traffic, pairs nodes and hosts A2A tasks, while chats, approvals and audit records stay in Forge Storage. Everything that touches hardware lives on the edge side, on the Jetson and the device:

| Path | Role |
|---|---|
| [`apps/edge-api`](./apps/edge-api) | FastAPI service: telemetry, guarded actions, firmware analysis, build and OTA, watchdog, USB monitor, forensics |
| [`apps/node-agent`](./apps/node-agent) | Outbound WebSocket agent and loopback proxy |
| [`apps/node-emu`](./apps/node-emu) | Docker images of an edge node. [`evaluation`](./apps/node-emu/evaluation) builds the test server that judges use; the other one is an optional private node |
| [`firmware/m5core`](./firmware/m5core) | M5Stack Core2 locker firmware, built with PlatformIO |

For the contracts, invariants and evidence behind every claim in this README, read [AGENTS.md](./AGENTS.md).

**Devices report. Agents diagnose. People decide.**

## 18. References

1. Siemens. *The True Cost of Downtime 2024.* [PDF](https://assets.new.siemens.com/siemens/assets/api/uuid:1b43afb5-2d07-47f7-9eb7-893fe7d0bc59/TCOD-2024_original.pdf)
2. Honeywell. *Honeywell report reveals silent residency is driving escalating cyber threat for industrial and critical infrastructure facilities*, April 2024, on the 2024 USB Threat Report. [Press release](https://www.honeywell.com/us/en/news/press-releases/2024/04/honeywell-report-reveals-silent-residency-is-driving-escalating-cyber-threat-for-industrial-and-critical-infrastructure-facilities)
3. Atlassian. *Who we are.* [atlassian.com/company](https://www.atlassian.com/company)
