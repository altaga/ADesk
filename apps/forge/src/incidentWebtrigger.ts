import api, { route } from "@forge/api";
import { kvs } from "@forge/kvs";
import crypto from "crypto";
import {
  assignJiraIssueAsApp,
  findAssignableAccountAsApp,
} from "./atlassianContext";

const MAX_BODY_BYTES = 32_768;
const MAX_CLOCK_SKEW_SEC = 120;
const NONCE_RE = /^[a-zA-Z0-9_-]{12,128}$/;
const SLUG_RE = /[^a-z0-9-]+/g;

interface WebtriggerRequest {
  method?: string;
  body?: string;
  headers?: Record<string, string | string[] | undefined>;
}

interface WebtriggerResponse {
  statusCode: number;
  headers: Record<string, string[]>;
  body: string;
}

interface IncidentPayload {
  action: "open" | "resolve";
  device_id: string;
  fault_code: string;
  severity: "info" | "warn" | "error";
  status: string;
  node_name: string;
  detail: string;
  resolution_note?: string | null;
  file?: string | null;
  line?: number | null;
  function_name?: string | null;
  recommended_owner: "edgeops" | "field_tech";
  triage_reason: string;
  telemetry?: {
    resolved_ip?: string | null;
    firmware_version?: string | null;
    uptime_ms?: number | null;
    free_heap_bytes?: number | null;
    worst_loop_ms?: number | null;
    rssi_dbm?: number | null;
    last_http?: number | null;
    mqtt?: boolean | null;
    reset_reason?: string | null;
  };
}

function jsonResponse(statusCode: number, payload: Record<string, unknown>): WebtriggerResponse {
  return {
    statusCode,
    headers: { "Content-Type": ["application/json"] },
    body: JSON.stringify(payload),
  };
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string {
  if (!headers) return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return (v[0] ?? "").trim();
      return (v ?? "").trim();
    }
  }
  return "";
}

function slugify(input: string, maxLen = 32): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/_/g, "-")
    .replace(SLUG_RE, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length !== 64) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

async function verifyRequestAuth(req: WebtriggerRequest, rawBody: string): Promise<{ ok: true } | { ok: false; status: number; code: string }> {
  const secret = (process.env.ADESK_INCIDENT_SECRET ?? "").trim();
  if (secret.length < 16) {
    return { ok: false, status: 503, code: "INCIDENT_SECRET_NOT_CONFIGURED" };
  }

  const tsStr = getHeader(req.headers, "x-adesk-timestamp");
  const nonce = getHeader(req.headers, "x-adesk-nonce");
  const sigHex = getHeader(req.headers, "x-adesk-signature").toLowerCase();

  if (!tsStr || !nonce || !sigHex || !NONCE_RE.test(nonce) || !/^[0-9a-f]{64}$/.test(sigHex)) {
    return { ok: false, status: 401, code: "UNAUTHORIZED" };
  }

  const ts = Number.parseInt(tsStr, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_CLOCK_SKEW_SEC) {
    return { ok: false, status: 401, code: "TIMESTAMP_OUT_OF_RANGE" };
  }

  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  const canonical = `POST\n/incident\n${tsStr}\n${nonce}\n${bodyHash}`;
  const expected = crypto.createHmac("sha256", secret).update(canonical, "utf8").digest("hex");

  if (!timingSafeHexEqual(expected, sigHex)) {
    return { ok: false, status: 401, code: "INVALID_SIGNATURE" };
  }

  const nonceHash = crypto.createHash("sha256").update(nonce, "utf8").digest("hex").slice(0, 32);
  const nonceKey = `inc_nonce:${nonceHash}`;
  const seen = await kvs.get(nonceKey);
  if (seen) {
    return { ok: false, status: 401, code: "REPLAYED_NONCE" };
  }
  await kvs.set(nonceKey, nowSec);

  return { ok: true };
}

function parseIncidentPayload(rawBody: string): { ok: true; data: IncidentPayload } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, error: "Invalid JSON body." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Body must be a JSON object." };
  }

  const obj = parsed as Record<string, unknown>;
  const actionRaw = typeof obj.action === "string" ? obj.action.trim().toLowerCase() : "open";
  const action: "open" | "resolve" = actionRaw === "resolve" ? "resolve" : "open";
  const deviceId = typeof obj.device_id === "string" ? obj.device_id.trim().slice(0, 64) : "";
  const faultCode = typeof obj.fault_code === "string" ? obj.fault_code.trim().slice(0, 64) : "";
  const detail = typeof obj.detail === "string" ? obj.detail.trim().slice(0, 500) : "";
  const resolutionNote =
    typeof obj.resolution_note === "string" ? obj.resolution_note.trim().slice(0, 500) : null;
  const nodeName = typeof obj.node_name === "string" ? obj.node_name.trim().slice(0, 64) : "jetson-edge";
  const status = typeof obj.status === "string" ? obj.status.trim().slice(0, 32) : "fault";
  const sevRaw = typeof obj.severity === "string" ? obj.severity.trim().toLowerCase() : "error";
  const severity: "info" | "warn" | "error" =
    sevRaw === "info" || sevRaw === "warn" || sevRaw === "error" ? sevRaw : "error";
  const ownerRaw = typeof obj.recommended_owner === "string" ? obj.recommended_owner.trim().toLowerCase() : "field_tech";
  const recommendedOwner: "edgeops" | "field_tech" = ownerRaw === "edgeops" ? "edgeops" : "field_tech";
  const triageReason =
    typeof obj.triage_reason === "string" ? obj.triage_reason.trim().slice(0, 400) : "";

  if (!deviceId || !faultCode) {
    return { ok: false, error: "device_id and fault_code are required." };
  }

  const telObj =
    obj.telemetry && typeof obj.telemetry === "object" && !Array.isArray(obj.telemetry)
      ? (obj.telemetry as Record<string, unknown>)
      : {};

  return {
    ok: true,
    data: {
      action,
      device_id: deviceId,
      fault_code: faultCode,
      severity,
      status,
      node_name: nodeName,
      detail: detail || `Detected ${faultCode} on ${deviceId}.`,
      resolution_note: resolutionNote,
      file: typeof obj.file === "string" ? obj.file.trim().slice(0, 128) : null,
      line: typeof obj.line === "number" && Number.isFinite(obj.line) ? Math.trunc(obj.line) : null,
      function_name: typeof obj.function_name === "string" ? obj.function_name.trim().slice(0, 64) : null,
      recommended_owner: recommendedOwner,
      triage_reason: triageReason,
      telemetry: {
        resolved_ip: typeof telObj.resolved_ip === "string" ? telObj.resolved_ip.slice(0, 64) : null,
        firmware_version: typeof telObj.firmware_version === "string" ? telObj.firmware_version.slice(0, 32) : null,
        uptime_ms: typeof telObj.uptime_ms === "number" ? Math.trunc(telObj.uptime_ms) : null,
        free_heap_bytes: typeof telObj.free_heap_bytes === "number" ? Math.trunc(telObj.free_heap_bytes) : null,
        worst_loop_ms: typeof telObj.worst_loop_ms === "number" ? Math.trunc(telObj.worst_loop_ms) : null,
        rssi_dbm: typeof telObj.rssi_dbm === "number" ? Math.trunc(telObj.rssi_dbm) : null,
        last_http: typeof telObj.last_http === "number" ? Math.trunc(telObj.last_http) : null,
        mqtt: typeof telObj.mqtt === "boolean" ? telObj.mqtt : null,
        reset_reason: typeof telObj.reset_reason === "string" ? telObj.reset_reason.slice(0, 48) : null,
      },
    },
  };
}

function buildAdfDescription(inc: IncidentPayload, fingerprint: string) {
  const tel = inc.telemetry ?? {};
  const locationParts = [inc.file, inc.line ? `:${inc.line}` : "", inc.function_name ? ` (${inc.function_name})` : ""]
    .filter(Boolean)
    .join("");

  const isUsbEvent = inc.fault_code.toUpperCase().startsWith("USB_");

  const triageHeadline =
    inc.recommended_owner === "edgeops"
      ? "ADesk Triage classification: software/firmware fault — routing to ADesk EdgeOps for remote OTA remediation."
      : "ADesk Triage classification: physical, network, or hardware security event — routing to an on-site Field Engineer.";

  const telemetryLines = isUsbEvent
    ? [
        `Reporting node: ${inc.node_name} · Status: ${inc.status}`,
        `Fault code: ${inc.fault_code} (${inc.severity})`,
        `Detail: ${inc.detail}`,
        `Hardware event: ${tel.reset_reason ?? "USB_INSERT"}`,
        `Deduplication fingerprint: ${fingerprint}`,
      ]
    : [
        `Device: ${inc.device_id} (${tel.resolved_ip ?? "unknown IP"}) · FW ${tel.firmware_version ?? "?"}`,
        `Reporting node: ${inc.node_name} · /api/health status: ${inc.status}`,
        `Fault code: ${inc.fault_code} (${inc.severity})${locationParts ? ` at ${locationParts}` : ""}`,
        `Detail: ${inc.detail}`,
        `Telemetry: worst_loop=${tel.worst_loop_ms ?? "?"} ms | last_http=${tel.last_http ?? "?"} | RSSI=${tel.rssi_dbm ?? "?"} dBm | free_heap=${tel.free_heap_bytes ?? "?"} B | uptime=${tel.uptime_ms ?? "?"} ms | reset=${tel.reset_reason ?? "?"}`,
        `Deduplication fingerprint: ${fingerprint}`,
      ];

  const nextSteps =
    "Managed by ADesk Triage. Software/OTA faults route to ADesk EdgeOps (HITL-gated); physical/hardware alerts route to the on-site Field Engineer and auto-resolve to Done once baseline health is restored.";

  return {
    type: "doc",
    version: 1,
    content: [
      {
        type: "heading",
        attrs: { level: 3 },
        content: [{ type: "text", text: triageHeadline }],
      },
      ...(inc.triage_reason
        ? [
            {
              type: "paragraph",
              content: [{ type: "text", text: inc.triage_reason }],
            },
          ]
        : []),
      {
        type: "bulletList",
        content: telemetryLines.map((line) => ({
          type: "listItem",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: line }],
            },
          ],
        })),
      },
      {
        type: "paragraph",
        content: [{ type: "text", text: nextSteps }],
      },
    ],
  };
}

async function findOpenIssueByFingerprint(projectKey: string, fpLabel: string): Promise<string | null> {
  const jql = `project = "${projectKey}" AND statusCategory != Done AND labels = "${fpLabel}" ORDER BY created DESC`;
  const resp = await api
    .asApp()
    .requestJira(route`/rest/api/3/search/jql?jql=${jql}&fields=key,status&maxResults=1`, {
      headers: { Accept: "application/json" },
    });

  if (!resp.ok) {
    throw new Error(`JIRA_SEARCH_FAILED_${resp.status}`);
  }
  const data = (await resp.json()) as { issues?: Array<{ key?: string }> };
  return data.issues?.[0]?.key ?? null;
}

async function resolveOpenIssue(
  issueKey: string,
  inc: IncidentPayload,
): Promise<{ transitioned: boolean; transitionName: string | null }> {
  const note =
    inc.resolution_note ||
    `Incident ${inc.fault_code} automatically resolved: hardware on ${inc.node_name} returned to the authorized baseline.`;

  await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      body: {
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Verified resolution by ADesk Watchdog: ", marks: [{ type: "strong" }] },
              { type: "text", text: note },
            ],
          },
        ],
      },
    }),
  });

  const trResp = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
    headers: { Accept: "application/json" },
  });
  if (!trResp.ok) {
    return { transitioned: false, transitionName: null };
  }
  const trData = (await trResp.json()) as {
    transitions?: Array<{
      id?: string;
      name?: string;
      to?: { statusCategory?: { key?: string } };
    }>;
  };
  const transitions = trData.transitions ?? [];
  const doneTransition =
    transitions.find((t) => t.to?.statusCategory?.key === "done") ??
    transitions.find((t) => /\b(done|resuelto|resolved|closed|cerrado)\b/i.test(t.name ?? ""));

  if (!doneTransition?.id) {
    return { transitioned: false, transitionName: null };
  }

  const doTr = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/transitions`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ transition: { id: doneTransition.id } }),
  });

  return { transitioned: doTr.ok, transitionName: doneTransition.name ?? "Done" };
}

export async function incidentWebtriggerHandler(req: WebtriggerRequest): Promise<WebtriggerResponse> {
  if ((req.method ?? "POST").toUpperCase() !== "POST") {
    return jsonResponse(405, { ok: false, error: "METHOD_NOT_ALLOWED" });
  }

  const rawBody = req.body ?? "";
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return jsonResponse(413, { ok: false, error: "PAYLOAD_TOO_LARGE" });
  }

  // 1. Authenticate (HMAC-SHA256 + timestamp + nonce replay guard, fail-closed)
  const auth = await verifyRequestAuth(req, rawBody);
  if (!auth.ok) {
    return jsonResponse(auth.status, { ok: false, error: auth.code });
  }

  // 2. Validate strict DTO allowlist
  const parsed = parseIncidentPayload(rawBody);
  if (!parsed.ok) {
    return jsonResponse(400, { ok: false, error: parsed.error });
  }
  const inc = parsed.data;

  const projectKey = ((process.env.ADESK_JIRA_PROJECT_KEY ?? "ADESK").trim().toUpperCase()).replace(/[^A-Z0-9_]/g, "") || "ADESK";
  const devSlug = slugify(inc.device_id, 24) || "device";
  const faultSlug = slugify(inc.fault_code, 32) || "fault";
  const fpLabel = `adesk-fp-${devSlug}-${faultSlug}`;

  try {
    // 3. Jira-native lookup by fingerprint label
    const existingKey = await findOpenIssueByFingerprint(projectKey, fpLabel);

    if (inc.action === "resolve") {
      if (!existingKey) {
        return jsonResponse(200, {
          ok: true,
          resolved: false,
          reason: "no_open_issue",
          fingerprint: fpLabel,
        });
      }
      const res = await resolveOpenIssue(existingKey, inc);
      return jsonResponse(200, {
        ok: true,
        resolved: true,
        issueKey: existingKey,
        transitioned: res.transitioned,
        transitionName: res.transitionName,
        fingerprint: fpLabel,
      });
    }

    if (existingKey) {
      return jsonResponse(200, {
        ok: true,
        created: false,
        deduplicated: true,
        issueKey: existingKey,
        fingerprint: fpLabel,
      });
    }

    // 4. Create unassigned Jira Task for human triage (EdgeOps vs field technician)
    const isUsbSecurity = inc.fault_code.toUpperCase().startsWith("USB_");
    const labels = [
      "adesk-auto",
      `adesk-device-${devSlug}`,
      fpLabel,
      inc.recommended_owner === "edgeops" ? "triage-ota" : "triage-field-tech",
      ...(isUsbSecurity ? ["security-hardware"] : []),
    ];

    const createResp = await api.asApp().requestJira(route`/rest/api/3/issue`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          issuetype: { name: "Task" },
          summary: `[Auto] ${inc.device_id}: ${inc.fault_code}`,
          description: buildAdfDescription(inc, fpLabel),
          labels,
        },
      }),
    });

    if (!createResp.ok) {
      return jsonResponse(502, { ok: false, error: `JIRA_CREATE_FAILED_${createResp.status}` });
    }

    const created = (await createResp.json()) as { key?: string; id?: string };

    // ADesk Triage keeps EVERY newly created incident in To Do until real work starts:
    // - Physical/hardware alerts assign the human Field Engineer immediately (push alert, stays To Do).
    // - Software/OTA alerts stay Unassigned in To Do so picking ADesk EdgeOps in Jira Agents
    //   actually fires the A2A workflow (REST PUT /assignee does NOT trigger Jira A2A webhooks).
    let assignedTo: string | null = null;
    let assignedAccountId: string | null = null;
    const transitionedToInProgress = false;

    if (created.key) {
      try {
        const reasonSuffix = inc.triage_reason ? ` ${inc.triage_reason}` : "";
        let triageStatusMsg: string;

        if (inc.recommended_owner === "field_tech") {
          const assignee = await findAssignableAccountAsApp(projectKey, "field_tech");
          if (assignee?.accountId) {
            const assigned = await assignJiraIssueAsApp(created.key, assignee.accountId);
            if (assigned) {
              assignedTo = assignee.displayName;
              assignedAccountId = assignee.accountId;
            }
          }
          triageStatusMsg = assignedTo
            ? `Assigned ${created.key} to ${assignedTo} (on-site field inspection). Remaining in To Do until the technician accepts and moves it to In Progress.${reasonSuffix}`
            : `Classified ${created.key} for on-site field inspection. Remaining in To Do awaiting technician assignment.${reasonSuffix}`;
        } else {
          await assignJiraIssueAsApp(created.key, null);
          triageStatusMsg = `Classified ${created.key} as a remote firmware/OTA fault (${inc.fault_code}). Remaining in To Do — select ADesk EdgeOps in the Agents picker (or run Diagnose in ADesk Edge Desk) to start autonomous remediation.${reasonSuffix}`;
        }

        await api.asApp().requestJira(route`/rest/api/3/issue/${created.key}/comment`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            body: {
              type: "doc",
              version: 1,
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "ADesk Triage: ", marks: [{ type: "strong" }] },
                    {
                      type: "text",
                      text: triageStatusMsg,
                    },
                  ],
                },
              ],
            },
          }),
        });
      } catch {
        // Best-effort; never fail incident creation if triage routing encounters an error.
      }
    }

    return jsonResponse(201, {
      ok: true,
      created: true,
      deduplicated: false,
      issueKey: created.key ?? null,
      fingerprint: fpLabel,
      recommendedOwner: inc.recommended_owner,
      assignedTo,
      assignedAccountId,
      transitionedToInProgress,
    });
  } catch {
    return jsonResponse(502, { ok: false, error: "JIRA_UPSTREAM_ERROR" });
  }
}
