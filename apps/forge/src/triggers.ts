import {
  postStructuredDiagnosticCommentAsApp,
  searchConfluenceRunbooksAsApp,
} from "./atlassianContext";
import { callRelayApi } from "./bridge";
import { appendAuditStore, createApprovalStore } from "./store";

// ─── Types for lifecycle triggers ────────────────────────────────────────────

interface AppInstalledContext {
  cloudId?: string;
  siteUrl?: string;
  productType?: string;
  installContext?: string;
}

interface AppPreuninstallContext {
  cloudId?: string;
  installContext?: string;
}

interface IssueCreatedEvent {
  issue?: {
    key?: string;
    fields?: {
      summary?: string;
      description?: unknown;
      labels?: string[];
    };
  };
}

interface TriggerContext {
  cloudId?: string;
  installContext?: string;
}

function extractCloudId(context: TriggerContext): string {
  if (context.cloudId?.trim()) {
    return context.cloudId.trim();
  }
  const install = context.installContext ?? "";
  const match = install.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1] : "";
}

function adfToText(node: unknown): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToText).filter(Boolean).join(" ");
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (Array.isArray(obj.content)) return obj.content.map(adfToText).filter(Boolean).join("\n");
  }
  return "";
}

export async function onIssueCreatedTrigger(event: IssueCreatedEvent, context: TriggerContext) {
  const issueKey = event.issue?.key?.trim() ?? "";
  const summary = event.issue?.fields?.summary?.trim() ?? "";
  const description = adfToText(event.issue?.fields?.description).trim().slice(0, 6000);
  const labels = (event.issue?.fields?.labels ?? []).map((l) => l.toLowerCase());

  // Auto-reported device incidents stay unassigned in To Do until a human decides
  // in Jira whether to assign EdgeOps (Jetson OTA) or a field technician.
  if (
    labels.includes("adesk-auto") ||
    /^\[auto\]/i.test(summary) ||
    /\bUSB_UNAUTHORIZED_/i.test(summary)
  ) {
    return { skipped: true, reason: "auto_reported_awaiting_triage" };
  }

  const shouldTriage =
    labels.includes("edge") ||
    labels.includes("adesk") ||
    labels.includes("firmware") ||
    labels.includes("ota") ||
    /\b(edge|adesk|jetson|node|board|kiosk|quiosco|firmware|m5core|ota|esp32|pasele|caja|pantalla|código|codigo)\b/i.test(
      `${summary} ${description}`,
    );

  if (!issueKey || !shouldTriage) {
    return { skipped: true };
  }

  const siteId = extractCloudId(context);
  if (!siteId) {
    return { skipped: true, reason: "missing_site_id" };
  }

  const actor = "adesk-jira-trigger";
  const nodesResp = await callRelayApi<{
    nodes?: Array<{ node_id: string; name: string; connected: boolean; shared?: boolean }>;
  }>({
    method: "GET",
    path: "/api/v1/nodes",
    siteId,
    actor,
  });

  const onlineNodes = (nodesResp.data?.nodes ?? []).filter((n) => n.connected);
  const onlineNode = onlineNodes.find((n) => !n.shared) ?? onlineNodes[0];
  const runbooks = await searchConfluenceRunbooksAsApp(summary || "edge node");
  const telemetrySummary: string[] = [];
  let nodeName = "No online edge node";
  let diagnosticText = "Automatic ADesk triage checked the relay: no edge board is currently online.";
  let queuedApprovalId: string | null = null;

  if (onlineNode) {
    nodeName = onlineNode.name;

    // Ask the Jetson to inspect live firmware code + telemetry and make a decision.
    const analyzeResp = await callRelayApi<{
        category?: string;
        analysis?: string;
        inspected_files?: string[];
        decision?: string;
        needs_approval?: boolean;
        proposed_action?: {
          action_type?: string;
          rel_path?: string;
          instruction?: string;
          target_host?: string;
          summary?: string;
          risk?: string;
        } | null;
        diff_preview?: { diff?: string } | null;
        telemetry?: {
          hostname?: string;
          os?: string;
          arch?: string;
          cpu_percent?: number;
          memory_percent?: number;
          disk_percent?: number;
        };
        m5core?: {
          effective_target_host?: string;
          network?: { resolved_ip?: string | null };
        };
    }>({
      method: "POST",
      path: `/api/v1/nodes/${encodeURIComponent(onlineNode.node_id)}/proxy`,
      siteId,
      actor,
      body: {
        method: "POST",
        path: "/api/agent/analyze",
        payload: {
          issue_key: issueKey,
          summary,
          description,
          runbooks: runbooks.slice(0, 4),
          preview_codegen: true,
        },
      },
    });

    const fmtPct = (v: unknown): string => (typeof v === "number" ? `${v}%` : "n/a");
    const data = analyzeResp.data;
    if (analyzeResp.ok && data) {
      const tel = data.telemetry;
      if (tel?.hostname) {
        telemetrySummary.push(
          `Node: ${onlineNode.name} (${tel.hostname}, ${tel.os ?? "linux"} · ${tel.arch ?? "unknown"})`,
          `CPU: ${fmtPct(tel.cpu_percent)} | Memory: ${fmtPct(tel.memory_percent)} | Disk: ${fmtPct(tel.disk_percent)}`,
        );
      }
      if (data.m5core?.network?.resolved_ip) {
        telemetrySummary.push(`M5Core OTA target: ${data.m5core.network.resolved_ip}`);
      }

      const parts: string[] = [
        `Edge analysis (${data.category ?? "diagnostics"} · decision: ${data.decision ?? "no_action"}):`,
        data.analysis || "Analysis completed.",
      ];
      if ((data.inspected_files ?? []).length > 0) {
        parts.push(`Inspected files: ${(data.inspected_files ?? []).join(", ")}`);
      }
      if (data.diff_preview?.diff) {
        parts.push(`Proposed diff preview:\n\`\`\`diff\n${data.diff_preview.diff.slice(0, 1600)}\n\`\`\``);
      }

      const prop = data.proposed_action;
      if (data.needs_approval && prop?.action_type) {
        const actionType = prop.action_type;
        const targetHost = prop.target_host ?? data.m5core?.effective_target_host ?? "caja-pasele.local";
        const explicitSummary =
          actionType === "firmware_ota"
            ? `${prop.summary ?? "Update M5Core firmware"} — [Single approval: apply patch to ${prop.rel_path ?? "firmware"} → build PlatformIO (env=ota, auto-rollback on error) → flash via wireless OTA to ${targetHost}]`
            : prop.summary ?? `Execute ${actionType} on ${onlineNode.name}`;

        const apr = await createApprovalStore({
          siteId,
          nodeId: onlineNode.node_id,
          issueKey,
          actionType,
          command: JSON.stringify({
            action_type: actionType,
            rel_path: prop.rel_path ?? null,
            instruction: prop.instruction ?? null,
            target_host: actionType === "recover_kiosk" ? null : targetHost,
          }),
          summary: explicitSummary,
          requestedBy: actor,
        });
        queuedApprovalId = apr.approval_id;
        parts.push(
          `Single HITL approval queued [${apr.approval_id}]: ${explicitSummary}. Approving once in ADesk Edge Desk automatically runs the entire chain.`,
        );
      }

      diagnosticText = parts.join("\n\n");
    } else {
      type TelPayload = {
        hostname?: string;
        os?: string;
        arch?: string;
        cpu_percent?: number;
        memory_percent?: number;
        disk_percent?: number;
        uptime_seconds?: number;
      };
      type KioskPayload = { state?: string; mode?: string };

      const [telResp, kioskResp] = await Promise.all([
        callRelayApi<{ data?: TelPayload } & TelPayload>({
          method: "POST",
          path: `/api/v1/nodes/${encodeURIComponent(onlineNode.node_id)}/proxy`,
          siteId,
          actor,
          body: { method: "GET", path: "/api/telemetry" },
        }),
        callRelayApi<{ data?: KioskPayload } & KioskPayload>({
          method: "POST",
          path: `/api/v1/nodes/${encodeURIComponent(onlineNode.node_id)}/proxy`,
          siteId,
          actor,
          body: { method: "GET", path: "/api/demo/kiosk/status" },
        }),
      ]);

      const tel = telResp.data?.data ?? telResp.data;
      const kiosk = kioskResp.data?.data ?? kioskResp.data;
      if (telResp.ok && tel?.hostname) {
        telemetrySummary.push(
          `Node: ${onlineNode.name} (${tel.hostname}, ${tel.os ?? "linux"} · ${tel.arch ?? "unknown"})`,
          `CPU: ${fmtPct(tel.cpu_percent)} | Memory: ${fmtPct(tel.memory_percent)} | Disk: ${fmtPct(tel.disk_percent)}`,
        );
        if (typeof tel.uptime_seconds === "number") {
          telemetrySummary.push(`Uptime: ${Math.round(tel.uptime_seconds)}s`);
        }
        if (kioskResp.ok && kiosk?.state) {
          telemetrySummary.push(`Kiosk: ${kiosk.state} (${kiosk.mode ?? "nominal"})`);
        }

        if (kioskResp.ok && kiosk?.state && kiosk.state !== "running") {
          diagnosticText = `Automatic ADesk triage reached ${onlineNode.name} and collected live telemetry. Kiosk service is ${kiosk.state} (${kiosk.mode ?? "fault"}). Assign ADesk EdgeOps or open ADesk Edge Desk to review and approve recovery.`;
        } else {
          diagnosticText = `Automatic ADesk triage reached ${onlineNode.name} and collected live telemetry. No active service fault was detected. Use ADesk Edge Desk or Rovo (ADesk Triage) to inspect files, run read-only diagnostics, or queue approved actions.`;
        }
      } else {
        diagnosticText = `Automatic ADesk triage reached ${onlineNode.name}, but live telemetry and analysis returned an error.`;
      }
    }
  }

  const commentPosted = await postStructuredDiagnosticCommentAsApp(issueKey, {
    nodeName,
    telemetrySummary,
    diagnosticText,
    runbooks,
  });

  await appendAuditStore({
    siteId,
    nodeId: onlineNode?.node_id ?? null,
    issueKey,
    actor,
    eventType: "trigger.issue_auto_triaged",
    status: commentPosted ? "ok" : "comment_skipped",
    detail: {
      node_name: nodeName,
      runbooks_matched: runbooks.length,
      queued_approval_id: queuedApprovalId,
    },
  });

  return {
    ok: true,
    issueKey,
    commentPosted,
    nodeId: onlineNode?.node_id ?? null,
    queuedApprovalId,
  };
}

interface IssueAssignedEvent {
  selfGenerated?: boolean;
  issue?: {
    key?: string;
  };
}

export async function onIssueAssignedTrigger(event: IssueAssignedEvent, _context: TriggerContext) {
  if (event.selfGenerated === true) {
    return { skipped: true, reason: "self_generated" };
  }
  const issueKey = event.issue?.key?.trim() ?? "";
  if (!issueKey) {
    return { skipped: true, reason: "missing_issue_key" };
  }

  // Never blindly move tickets to In Progress on assignment alone.
  // Humans accept/start their own tickets; ADesk EdgeOps transitions to In Progress
  // inside AgentTaskDO.ts (and ADesk Edge Desk inside resolver.ts) only when real work starts.
  return { skipped: true, reason: "transition_managed_by_active_execution", issueKey };
}

// ─── App lifecycle triggers ───────────────────────────────────────────────────

/**
 * Persist an installation record in D1 when the Forge app is installed on a site.
 * Uses the HMAC bridge (consistent with other Forge→relay calls).
 */
export async function onAppInstalledTrigger(
  _event: Record<string, unknown>,
  context: AppInstalledContext,
) {
  const cloudId = extractCloudId(context);
  if (!cloudId) return { skipped: true, reason: "missing_cloud_id" };

  try {
    await callRelayApi({
      method: "POST",
      path: "/atlassian/installed",
      siteId: cloudId,
      actor: "adesk-lifecycle",
      body: {
        cloudId,
        siteUrl: context.siteUrl ?? null,
        productType: context.productType ?? "jira",
      },
    });
  } catch {
    // Best-effort; do not fail app install if relay is temporarily unreachable.
  }

  return { ok: true, cloudId };
}

/**
 * Remove the installation record from D1 before the app is uninstalled.
 */
export async function onAppPreuninstallTrigger(
  _event: Record<string, unknown>,
  context: AppPreuninstallContext,
) {
  const cloudId = extractCloudId(context);
  if (!cloudId) return { skipped: true, reason: "missing_cloud_id" };

  try {
    await callRelayApi({
      method: "POST",
      path: "/atlassian/pre-uninstall",
      siteId: cloudId,
      actor: "adesk-lifecycle",
      body: { cloudId },
    });
  } catch {
    // Best-effort.
  }

  return { ok: true, cloudId };
}
