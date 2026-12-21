import { invoke } from "@forge/bridge";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatMarkdown } from "./components/ChatMarkdown";
import { DeskGuide, type DeskView } from "./components/DeskGuide";
import { IncidentMission, type MissionStep } from "./components/IncidentMission";
import { OpsStatusStrip, type OpsCell } from "./components/OpsStatusStrip";

interface IssueInfo {
  key: string;
  summary: string;
  status: string;
  issueType: string;
  priority: string | null;
  projectKey: string;
  assigneeName?: string | null;
  descriptionText?: string;
}

interface NodeSummary {
  node_id: string;
  /** True for the evaluation node that every site can use; the relay hides its owner. */
  shared?: boolean;
  name: string;
  platform: string;
  arch: string;
  connected: boolean;
  last_seen_at: string | null;
}

interface TelemetryData {
  hostname: string;
  os: string;
  arch: string;
  uptime_seconds: number;
  cpu_percent: number;
  memory_total_mb: number;
  memory_used_mb: number;
  memory_percent: number;
  disk_total_gb: number;
  disk_used_gb: number;
  disk_percent: number;
  gpu: {
    vendor: string;
    name: string;
    utilization_percent: number | null;
    temperature_c: number | null;
  } | null;
  workspace_root: string;
  collected_at: string;
}

interface OllamaModel {
  name: string;
  size_mb: number;
  parameter_size?: string | null;
  quantization?: string | null;
}

interface WorkspaceEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number | null;
}

interface ChatSummary {
  chat_id: string;
  title: string;
  node_id: string | null;
  issue_key: string | null;
  updated_at: string;
}

interface ToolStep {
  tool: string;
  target: string;
  status: string;
  output: string;
}

interface ChatMessage {
  message_id: string;
  chat_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  route_tier: string | null;
  model_used: string | null;
  latency_ms: number | null;
  tool_steps_json: string | null;
  created_at: string;
}

interface ApprovalRecord {
  approval_id: string;
  node_id: string;
  issue_key: string | null;
  action_type: string;
  command: string;
  summary: string;
  requested_by: string;
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  decided_by: string | null;
  decision_reason: string | null;
  execution_output: string | null;
  created_at: string;
}

interface AuditEvent {
  event_id: string;
  node_id: string | null;
  issue_key: string | null;
  actor: string;
  event_type: string;
  status: string;
  detail_json: string;
  created_at: string;
}

interface ConfluenceHit {
  id: string;
  title: string;
  spaceKey: string;
  url: string;
  excerpt: string;
}

interface TeamworkGraphData {
  cloudId: string;
  graphGatewayStatus: "ok" | "unavailable";
  tenantName: string | null;
  stakeholders: Array<{ role: string; displayName: string }>;
  linkedIssues: Array<{ key: string; relationship: string; summary: string }>;
  edges: Array<{ from: string; to: string; relation: string }>;
}

interface BridgeResult<T> {
  ok: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

type RouteTierChoice = "auto" | "local_fast" | "local_deep" | "cloud_fast" | "cloud_heavy";
type IssuePanelTab = "diagnose" | "approvals" | "files" | "context";

function unwrap<T>(res: BridgeResult<T>, fallbackMsg: string): T {
  if (!res || !res.ok || res.data === undefined) {
    throw new Error(res?.error?.message || fallbackMsg);
  }
  return res.data;
}

/** One failed call must not blank the whole desk: it becomes an error result of its own. */
async function call<T>(method: string, payload?: Record<string, unknown>): Promise<BridgeResult<T>> {
  try {
    return await invoke<BridgeResult<T>>(method, payload);
  } catch (err) {
    return { ok: false, error: { message: err instanceof Error ? err.message : "The request failed." } };
  }
}

function nodeLabel(node: NodeSummary): string {
  return `${node.name} (${node.shared ? "shared, " : ""}${node.connected ? "online" : "offline"})`;
}

function formatUptime(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hrs}h ${mins}m`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

/** Command output as text; any other result stays as readable JSON. */
function formatExecution(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { exit_code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
    if (typeof parsed.exit_code === "number") {
      return [`exit=${parsed.exit_code}`, parsed.stdout, parsed.stderr]
        .filter((part): part is string => typeof part === "string" && part.trim() !== "")
        .map((part) => part.trim())
        .join("\n");
    }
    if (typeof parsed.message === "string") return parsed.message;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

const DECISION_TITLES: Record<string, string> = {
  recover_kiosk: "Restart the kiosk service",
  firmware_ota: "Update the device firmware",
  firmware_codegen: "Change the device firmware",
  firmware_rollback: "Roll back the device firmware",
};

/** Agent decisions travel as JSON; the operator reads what they do instead. */
function approvalTitle(apr: { action_type: string; command: string }): string {
  return DECISION_TITLES[apr.action_type] ?? apr.command;
}

function approvalDetail(apr: { action_type: string; issue_key: string | null; summary: string }): string {
  return [apr.issue_key, apr.action_type, apr.summary].filter(Boolean).join(" · ");
}

function parseToolSteps(raw: string | null): ToolStep[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ToolStep[]) : [];
  } catch {
    return [];
  }
}

export function App() {
  const [surface, setSurface] = useState<"issuePanel" | "globalPage">("globalPage");
  const [view, setView] = useState<DeskView>("chat");
  const [issueTab, setIssueTab] = useState<IssuePanelTab>("diagnose");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const [siteId, setSiteId] = useState("");
  const [nativeIssue, setNativeIssue] = useState<IssueInfo | null>(null);
  const [recentIssues, setRecentIssues] = useState<IssueInfo[]>([]);
  const [selectedIssueKey, setSelectedIssueKey] = useState("");

  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState("");

  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);
  const [kioskStatus, setKioskStatus] = useState<{
    state: string;
    mode: string;
  } | null>(null);
  const [recoveringKiosk, setRecoveringKiosk] = useState(false);
  const [injectingFault, setInjectingFault] = useState(false);
  const [missionPhase, setMissionPhase] = useState<
    "idle" | "observed" | "authorized" | "recovered"
  >("idle");
  const [ollamaModels, setOllamaModels] = useState<OllamaModel[]>([]);
  const [wsPath, setWsPath] = useState(".");
  const [wsEntries, setWsEntries] = useState<WorkspaceEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<{ path: string; content: string } | null>(null);

  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<string>("");
  const [armedDelete, setArmedDelete] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [promptInput, setPromptInput] = useState("");
  const [routeTier, setRouteTier] = useState<RouteTierChoice>("auto");
  const [selectedModel, setSelectedModel] = useState("");
  const [includeAtlassianContext, setIncludeAtlassianContext] = useState(true);
  const [sendingChat, setSendingChat] = useState(false);

  const [shellCmd, setShellCmd] = useState("uname -a");
  const [shellLog, setShellLog] = useState<Array<{ cmd: string; output: string }>>([]);
  const [shellRunning, setShellRunning] = useState(false);

  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [decisionReasons, setDecisionReasons] = useState<Record<string, string>>({});
  const [newCmd, setNewCmd] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [newActionType, setNewActionType] = useState<"shell" | "patch" | "deploy">("shell");

  const [runbooks, setRunbooks] = useState<ConfluenceHit[]>([]);
  const [teamworkGraph, setTeamworkGraph] = useState<TeamworkGraphData | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);

  const pairDialogRef = useRef<HTMLDialogElement | null>(null);
  const [pairNodeName, setPairNodeName] = useState("edge-node-01");
  const [pairCodeResult, setPairCodeResult] = useState<{ code: string; expires_at: string } | null>(null);

  const activeIssue =
    nativeIssue ?? recentIssues.find((item) => item.key === selectedIssueKey) ?? null;

  // Only the newest load may write state: a slow, older reply must not undo a newer one.
  const nodeLoad = useRef(0);

  const loadNodeContext = useCallback(async (nodeId: string, dirPath = ".") => {
    const load = (nodeLoad.current += 1);
    const isCurrent = () => nodeLoad.current === load;

    // Each panel fills as soon as its own reading arrives.
    await Promise.all([
      call<{ data?: TelemetryData } & TelemetryData>("getNodeTelemetry", { node_id: nodeId }).then((res) => {
        if (isCurrent()) setTelemetry(res.ok && res.data ? (res.data.data ?? res.data) : null);
      }),
      call<{ data?: { models?: OllamaModel[] }; models?: OllamaModel[] }>("getOllamaModels", {
        node_id: nodeId,
      }).then((res) => {
        if (isCurrent()) setOllamaModels(res.ok ? (res.data?.data?.models ?? res.data?.models ?? []) : []);
      }),
      call<{ data?: { entries?: WorkspaceEntry[] }; entries?: WorkspaceEntry[] }>("listNodeWorkspace", {
        node_id: nodeId,
        path: dirPath,
      }).then((res) => {
        if (!isCurrent() || !res.ok || !res.data) return;
        setWsPath(dirPath);
        setWsEntries(res.data.data?.entries ?? res.data.entries ?? []);
      }),
      call<{ data?: { state?: string; mode?: string }; state?: string; mode?: string }>("getKioskStatus", {
        node_id: nodeId,
      }).then((res) => {
        if (!isCurrent()) return;
        const raw = res.ok ? (res.data?.data ?? res.data) : undefined;
        setKioskStatus(typeof raw?.state === "string" ? { state: raw.state, mode: raw.mode ?? "unknown" } : null);
      }),
    ]);
  }, []);

  const loadIssueScopedData = useCallback(async (issueKeyArg: string) => {
    const scopePayload = issueKeyArg ? { selected_issue_key: issueKeyArg } : { scope: "all" };
    const [approvalsRes, auditRes, contextRes, graphRes] = await Promise.all([
      call<{ approvals: ApprovalRecord[] }>("listApprovals", scopePayload),
      call<{ events: AuditEvent[] }>("listAudit", scopePayload),
      call<{ runbooks: ConfluenceHit[] }>("getConnectedContext", {
        selected_issue_key: issueKeyArg || undefined,
      }),
      call<TeamworkGraphData>("getTeamworkGraph", {
        selected_issue_key: issueKeyArg || undefined,
      }),
    ]);
    if (approvalsRes.ok && approvalsRes.data) setApprovals(approvalsRes.data.approvals);
    if (auditRes.ok && auditRes.data) setAuditEvents(auditRes.data.events);
    if (contextRes.ok && contextRes.data) setRunbooks(contextRes.data.runbooks);
    if (graphRes.ok && graphRes.data) setTeamworkGraph(graphRes.data);
  }, []);

  const loadChatMessages = useCallback(async (chatId: string) => {
    if (!chatId) {
      setMessages([]);
      return;
    }
    const res = await call<{ messages: ChatMessage[] }>("getChatMessages", { chat_id: chatId });
    if (res.ok && res.data) {
      setMessages(res.data.messages);
    }
  }, []);

  // Read through a ref: a changed selection must not reload the whole desk.
  const selection = useRef({ activeChatId, selectedIssueKey, selectedNodeId });
  selection.current = { activeChatId, selectedIssueKey, selectedNodeId };

  const refreshAll = useCallback(async () => {
    const { activeChatId, selectedIssueKey, selectedNodeId } = selection.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const ctxRes = await invoke<
        BridgeResult<{
          site_id: string;
          surface?: "issuePanel" | "globalPage";
          issue: IssueInfo | null;
          recent_issues?: IssueInfo[];
        }>
      >("getContext");
      const ctx = unwrap(ctxRes, "Unable to load Forge context.");
      setSiteId(ctx.site_id);
      setSurface(ctx.surface ?? (ctx.issue ? "issuePanel" : "globalPage"));
      setNativeIssue(ctx.issue);
      const recent = ctx.recent_issues ?? [];
      setRecentIssues(recent);

      const resolvedIssueKey = ctx.issue?.key || selectedIssueKey || recent[0]?.key || "";
      setSelectedIssueKey(resolvedIssueKey);

      const [nodesRes, chatsRes] = await Promise.all([
        call<{ nodes: NodeSummary[] }>("listNodes"),
        call<{ chats: ChatSummary[] }>("listChats"),
      ]);

      // Show what did load, and say what did not.
      const nodeList = nodesRes.data?.nodes ?? [];
      const chatList = chatsRes.data?.chats ?? [];
      const failed = [nodesRes, chatsRes].find((res) => !res.ok);
      if (failed) setErrorMsg(failed.error?.message ?? "Some desk data could not be loaded. Select Refresh.");
      setNodes(nodeList);
      setChats(chatList);

      const preferredNode =
        selectedNodeId && nodeList.some((n) => n.node_id === selectedNodeId)
          ? selectedNodeId
          : nodeList.find((n) => n.connected)?.node_id ?? nodeList[0]?.node_id ?? "";
      setSelectedNodeId(preferredNode);

      // On a work item, open only its own conversation, never the latest one of another work item.
      const ownChats = ctx.issue ? chatList.filter((c) => c.issue_key === ctx.issue?.key) : chatList;
      const preferredChat =
        activeChatId && ownChats.some((c) => c.chat_id === activeChatId)
          ? activeChatId
          : ownChats[0]?.chat_id ?? "";
      setActiveChatId(preferredChat);
      // The desk is usable from here; its panels fill as the node answers.
      setLoading(false);

      await Promise.all([
        loadIssueScopedData(resolvedIssueKey),
        preferredNode && nodeList.find((n) => n.node_id === preferredNode)?.connected
          ? loadNodeContext(preferredNode)
          : Promise.resolve(),
        preferredChat ? loadChatMessages(preferredChat) : Promise.resolve(),
      ]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to initialize ADesk.");
    } finally {
      setLoading(false);
    }
  }, [loadChatMessages, loadIssueScopedData, loadNodeContext]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const activeNode = nodes.find((n) => n.node_id === selectedNodeId) ?? null;
  const pendingCount = approvals.filter((a) => a.status === "pending").length;
  const kioskDown =
    kioskStatus?.state === "stopped" || kioskStatus?.mode === "service_stopped";
  const boardOnline = Boolean(activeNode?.connected);

  const opsCells: OpsCell[] = [
    {
      index: "01",
      label: "Board",
      value: activeNode ? (boardOnline ? "ONLINE" : "OFFLINE") : "UNPAIRED",
      detail: activeNode
        ? `${activeNode.name}${activeNode.shared ? " · shared evaluation node" : ""}`
        : "Pair a board from Fleet",
      tone: !activeNode ? "idle" : boardOnline ? "ok" : "danger",
    },
    {
      index: "02",
      label: "Kiosk",
      value: !kioskStatus ? "UNKNOWN" : kioskDown ? "STOPPED" : "RUNNING",
      detail: kioskStatus ? `${kioskStatus.state} · ${kioskStatus.mode}` : "No status yet",
      tone: !kioskStatus ? "idle" : kioskDown ? "warn" : "ok",
    },
    {
      index: "03",
      label: "HITL",
      value: pendingCount > 0 ? `${pendingCount} PENDING` : "CLEAR",
      detail: pendingCount > 0 ? "Approvals waiting" : "No gated actions queued",
      tone: pendingCount > 0 ? "warn" : "ok",
    },
  ];

  const missionSteps: MissionStep[] = [
    {
      id: "observe",
      index: "01",
      title: "Observe",
      body: boardOnline
        ? "Live telemetry and service state from the board."
        : "Board offline — reconnect the edge agent.",
      state: boardOnline ? "done" : "blocked",
    },
    {
      id: "decide",
      index: "02",
      title: "Decide",
      body: kioskDown
        ? "Fault detected. Diagnosis should explain root cause."
        : "Nominal — inject a fault or run Diagnose for a brief.",
      state:
        missionPhase === "observed" || missionPhase === "authorized" || missionPhase === "recovered"
          ? "done"
          : kioskDown
            ? "active"
            : "pending",
    },
    {
      id: "authorize",
      index: "03",
      title: "Authorize",
      body: kioskDown
        ? "Human gate: Recover Kiosk (or reply in ADesk EdgeOps)."
        : "No remediation gate open.",
      state:
        missionPhase === "recovered"
          ? "done"
          : kioskDown
            ? "active"
            : "pending",
    },
    {
      id: "execute",
      index: "04",
      title: "Execute",
      body:
        missionPhase === "recovered"
          ? "Recovery ran on the real board process."
          : "Gated action runs only after authorize.",
      state: missionPhase === "recovered" ? "done" : "pending",
    },
    {
      id: "audit",
      index: "05",
      title: "Audit",
      body: "Post structured evidence back to the Jira ticket.",
      state: missionPhase === "recovered" ? "active" : "pending",
    },
  ];

  const handleNewChat = async () => {
    setErrorMsg(null);
    try {
      const res = await invoke<BridgeResult<{ chat: ChatSummary }>>("createChat", {
        title: activeIssue ? `${activeIssue.key} Session` : "New Operator Session",
        node_id: selectedNodeId || undefined,
        selected_issue_key: selectedIssueKey || undefined,
      });
      const created = unwrap(res, "Unable to create chat.").chat;
      setChats((prev) => [created, ...prev]);
      setActiveChatId(created.chat_id);
      setMessages([]);
      setView("chat");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to create chat.");
    }
  };

  const handleDeleteChat = async (chatId: string) => {
    // The first click arms the button; the second one deletes.
    if (armedDelete !== chatId) {
      setArmedDelete(chatId);
      return;
    }
    setArmedDelete(null);
    setErrorMsg(null);
    try {
      unwrap(await call<{ deleted: boolean }>("deleteChat", { chat_id: chatId }), "Unable to delete the chat.");
      setChats((prev) => prev.filter((c) => c.chat_id !== chatId));
      if (activeChatId === chatId) {
        setActiveChatId("");
        setMessages([]);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to delete chat.");
    }
  };

  const applyChatOutcome = useCallback(
    async (data: {
      chat_id: string;
      assistant_message: ChatMessage | null;
      queued_approvals: ApprovalRecord[];
    }) => {
      if (!activeChatId && data.chat_id) {
        setActiveChatId(data.chat_id);
        const listRes = await invoke<BridgeResult<{ chats: ChatSummary[] }>>("listChats");
        if (listRes.ok && listRes.data) setChats(listRes.data.chats);
      }
      if (data.assistant_message) {
        setMessages((prev) => [...prev, data.assistant_message!]);
      }
      if (data.queued_approvals && data.queued_approvals.length > 0) {
        // The backend returns an approval that already waits instead of queuing it twice.
        const queuedIds = new Set(data.queued_approvals.map((a) => a.approval_id));
        setApprovals((prev) => [...data.queued_approvals, ...prev.filter((a) => !queuedIds.has(a.approval_id))]);
      }
    },
    [activeChatId],
  );

  const handleSendMessage = async (textOverride?: string) => {
    const content = (textOverride ?? promptInput).trim();
    if (!content || sendingChat) return;
    setSendingChat(true);
    setErrorMsg(null);
    if (!textOverride) setPromptInput("");

    const optimisticUser: ChatMessage = {
      message_id: `tmp_${Date.now()}`,
      chat_id: activeChatId,
      role: "user",
      content,
      route_tier: null,
      model_used: null,
      latency_ms: null,
      tool_steps_json: null,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);

    try {
      const res = await invoke<
        BridgeResult<{
          chat_id: string;
          assistant_message: ChatMessage | null;
          queued_approvals: ApprovalRecord[];
        }>
      >("sendChatMessage", {
        chat_id: activeChatId || undefined,
        node_id: selectedNodeId || undefined,
        selected_issue_key: selectedIssueKey || undefined,
        message: content,
        tier: routeTier,
        model: selectedModel || undefined,
        include_atlassian_context: includeAtlassianContext,
        has_local_ollama: ollamaModels.length > 0,
      });
      await applyChatOutcome(unwrap(res, "Chat turn failed."));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to complete chat turn.");
    } finally {
      setSendingChat(false);
    }
  };

  const handleInjectFault = async () => {
    if (!selectedNodeId || injectingFault) return;
    setInjectingFault(true);
    setErrorMsg(null);
    try {
      const res = await invoke<
        BridgeResult<{ data?: { state?: string; mode?: string }; state?: string; mode?: string }>
      >("injectKioskFault", {
        node_id: selectedNodeId,
        mode: "service_stopped",
        selected_issue_key: selectedIssueKey || undefined,
      });
      const data = unwrap(res, "Fault injection failed.");
      const inner = data.data ?? data;
      setKioskStatus({
        state: String(inner.state ?? "stopped"),
        mode: String(inner.mode ?? "service_stopped"),
      });
      setMissionPhase("observed");
      setStatusBanner(
        `Fault injected on ${activeNode?.name || selectedNodeId}: service_stopped. Run Diagnose, then authorize Recover.`,
      );
      await loadNodeContext(selectedNodeId, wsPath);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Fault injection failed.");
    } finally {
      setInjectingFault(false);
    }
  };

  const handleRecoverKiosk = async () => {
    if (!selectedNodeId || recoveringKiosk) return;
    setRecoveringKiosk(true);
    setMissionPhase("authorized");
    setErrorMsg(null);
    try {
      const res = await invoke<
        BridgeResult<{
          data?: { state?: string; mode?: string; recovered_from?: string };
          state?: string;
          mode?: string;
        }>
      >("recoverKiosk", {
        node_id: selectedNodeId,
        selected_issue_key: selectedIssueKey || undefined,
      });
      const data = unwrap(res, "Kiosk recovery failed.");
      const inner = data.data ?? data;
      if (inner.state !== "running") {
        throw new Error("The node did not confirm that the kiosk service is running.");
      }
      setKioskStatus({ state: inner.state, mode: inner.mode ?? "unknown" });
      setMissionPhase("recovered");
      setStatusBanner(
        `Recovered ${activeNode?.name || selectedNodeId} → ${inner.state}. Post evidence to Jira to close the loop.`,
      );
      setIssueTab("diagnose");
      await loadNodeContext(selectedNodeId, wsPath);
    } catch (err) {
      setMissionPhase("observed");
      setErrorMsg(err instanceof Error ? err.message : "Kiosk recovery failed.");
    } finally {
      setRecoveringKiosk(false);
    }
  };

  const handleGuidedDiagnosis = async () => {
    if (!selectedIssueKey || sendingChat) return;
    setSendingChat(true);
    setErrorMsg(null);
    const optimisticUser: ChatMessage = {
      message_id: `tmp_${Date.now()}`,
      chat_id: activeChatId,
      role: "user",
      content: `Diagnose ${selectedIssueKey} with live board telemetry and Confluence runbooks.`,
      route_tier: null,
      model_used: null,
      latency_ms: null,
      tool_steps_json: null,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);

    try {
      const res = await invoke<
        BridgeResult<{
          chat_id: string;
          assistant_message: ChatMessage | null;
          queued_approvals: ApprovalRecord[];
        }>
      >("runGuidedDiagnosis", {
        chat_id: activeChatId || undefined,
        node_id: selectedNodeId || undefined,
        selected_issue_key: selectedIssueKey,
      });
      await applyChatOutcome(unwrap(res, "Guided diagnosis failed."));
      setMissionPhase((prev) => (prev === "recovered" ? prev : "observed"));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Guided diagnosis failed.");
    } finally {
      setSendingChat(false);
    }
  };

  const handlePostToJira = async () => {
    if (!selectedIssueKey) {
      setErrorMsg("Select a Jira ticket first to post evidence.");
      return;
    }
    setErrorMsg(null);
    setStatusBanner(null);
    const latestAssistant = [...messages].reverse().find((m) => m.role === "assistant");
    try {
      const res = await invoke<BridgeResult<{ issue_key: string; posted: boolean }>>("postDiagnosticToJira", {
        node_id: selectedNodeId || undefined,
        node_name: activeNode?.name,
        selected_issue_key: selectedIssueKey,
        diagnostic_text: latestAssistant?.content || shellLog[0]?.output || undefined,
      });
      const data = unwrap(res, "Unable to post evidence comment to Jira.");
      setStatusBanner(`Posted structured telemetry & diagnosis comment to ${data.issue_key}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to post to Jira.");
    }
  };

  const handleRunShell = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedNodeId || !shellCmd.trim() || shellRunning) return;
    const cmd = shellCmd.trim();
    setShellRunning(true);
    setErrorMsg(null);
    try {
      const res = await invoke<BridgeResult<{ data?: { stdout?: string; stderr?: string; exit_code?: number } }>>(
        "runReadonlyDiagnostic",
        { node_id: selectedNodeId, command: cmd },
      );
      if (res.ok && res.data) {
        const inner = res.data.data ?? (res.data as unknown as { stdout?: string; stderr?: string; exit_code?: number });
        const outText = `exit=${inner.exit_code ?? "unknown"}\n${inner.stdout || ""}${inner.stderr ? `\n${inner.stderr}` : ""}`.trim();
        setShellLog((prev) => [{ cmd, output: outText }, ...prev]);
      } else if (res.error?.code === "APPROVAL_REQUIRED" || (res.error?.message ?? "").includes("approval")) {
        const aprRes = await invoke<BridgeResult<{ approval: ApprovalRecord }>>("createApproval", {
          node_id: selectedNodeId,
          selected_issue_key: selectedIssueKey || undefined,
          action_type: "shell",
          command: cmd,
          summary: `Shell command queued from Machine Shell: ${cmd}`,
        });
        if (aprRes.ok && aprRes.data?.approval) {
          setApprovals((prev) => [aprRes.data!.approval, ...prev]);
          setShellLog((prev) => [
            { cmd, output: `Queued for approval (${aprRes.data!.approval.approval_id}). Open Approvals to decide.` },
            ...prev,
          ]);
        } else {
          throw new Error(aprRes.error?.message || "The approval could not be queued.");
        }
      } else {
        throw new Error(res.error?.message || "Command blocked or failed.");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Shell execution failed.");
    } finally {
      setShellRunning(false);
    }
  };

  const handleDecision = async (approvalId: string, decision: "approve" | "reject") => {
    if (decidingId) return;
    setDecidingId(approvalId);
    setErrorMsg(null);
    setStatusBanner(null);
    try {
      const res = await invoke<BridgeResult<{ approval: ApprovalRecord }>>("decideApproval", {
        approval_id: approvalId,
        decision,
        reason: decisionReasons[approvalId] ?? "",
      });
      const updated = unwrap(res, `Failed to ${decision} approval.`).approval;
      setApprovals((prev) => prev.map((a) => (a.approval_id === approvalId ? updated : a)));
      if (updated.status === "failed") {
        setErrorMsg("The approved action ran but did not succeed. Its output is in the approval record.");
      } else {
        setStatusBanner(
          `Recorded ${updated.status.toUpperCase()}${updated.issue_key ? ` and posted an audit comment to ${updated.issue_key}` : ""}.`,
        );
      }
      if (decision === "approve" && selectedNodeId) void loadNodeContext(selectedNodeId, wsPath);
      const auditRes = await invoke<BridgeResult<{ events: AuditEvent[] }>>("listAudit", {
        selected_issue_key: selectedIssueKey || undefined,
      });
      if (auditRes.ok && auditRes.data) setAuditEvents(auditRes.data.events);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Approval decision failed.");
    } finally {
      setDecidingId(null);
    }
  };

  const handleOpenFile = async (filePath: string) => {
    if (!selectedNodeId) return;
    setErrorMsg(null);
    try {
      const res = await invoke<BridgeResult<{ data?: { path: string; content: string } }>>("readNodeFile", {
        node_id: selectedNodeId,
        path: filePath,
      });
      const payload = unwrap(res, "Unable to read file.");
      const fileData = payload.data ?? (payload as unknown as { path: string; content: string });
      setSelectedFile(fileData);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to read file.");
    }
  };

  const handleStartPairing = async () => {
    setErrorMsg(null);
    try {
      const res = await invoke<BridgeResult<{ code: string; expires_at: string }>>("startPairing", {
        node_name: pairNodeName,
      });
      setPairCodeResult(unwrap(res, "Unable to issue pairing code."));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Pairing request failed.");
    }
  };

  const handleCreateApproval = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedNodeId || !newCmd.trim() || !newSummary.trim()) return;
    setErrorMsg(null);
    try {
      const res = await invoke<BridgeResult<{ approval: ApprovalRecord }>>("createApproval", {
        node_id: selectedNodeId,
        selected_issue_key: selectedIssueKey || undefined,
        action_type: newActionType,
        command: newCmd.trim(),
        summary: newSummary.trim(),
      });
      const created = unwrap(res, "Unable to create approval.").approval;
      setApprovals((prev) => [created, ...prev]);
      setNewCmd("");
      setNewSummary("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to queue approval.");
    }
  };

  const renderChatFeed = () => (
    <>
      {messages.length === 0 ? (
        <div className="empty-state">
          <h2 className="card-title">
            {activeIssue ? `Investigate ${activeIssue.key}` : "Hybrid Operator Desk"}
          </h2>
          <p className="brand-subtitle">
            {activeIssue
              ? activeIssue.summary
              : ollamaModels.length > 0
                ? "Short turns run on the board’s local model; diagnosis runs on Workers AI with live board context."
                : "Answers run on Workers AI with live board context."}
          </p>
          <div className="starter-grid">
            {[
              activeIssue
                ? `Diagnose ${activeIssue.key} using live board metrics and Confluence runbooks`
                : "Check live board telemetry, memory, and disk usage",
              "Inspect files in the edge workspace",
              "Run git status on the board and summarize state",
              "Propose a safe service restart check for HITL approval",
            ].map((starter) => (
              <button
                key={starter}
                type="button"
                className="starter-btn"
                onClick={() => void handleSendMessage(starter)}
              >
                {starter}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="chat-timeline">
          {messages.map((msg) => {
            const steps = parseToolSteps(msg.tool_steps_json);
            return (
              <article
                key={msg.message_id}
                className={`msg-card ${msg.role === "user" ? "msg-user" : ""}`}
              >
                <div className="msg-head">
                  <span className="msg-role">{msg.role === "user" ? "Operator" : "ADesk"}</span>
                  {msg.route_tier && (
                    <span className="route-badge">
                      {msg.route_tier} · {msg.model_used || "model"}
                      {msg.latency_ms !== null ? ` · ${msg.latency_ms}ms` : ""}
                    </span>
                  )}
                </div>
                {msg.role === "assistant" ? (
                  <ChatMarkdown content={msg.content} />
                ) : (
                  <p className="msg-body">{msg.content}</p>
                )}
                {steps.map((step, idx) => (
                  <div key={`${msg.message_id}_${idx}`} className="tool-step">
                    <strong>
                      [{step.tool}] {step.target}
                    </strong>{" "}
                    — <span>{step.status}</span>
                    {step.output && <pre className="code-block">{step.output}</pre>}
                  </div>
                ))}
              </article>
            );
          })}
        </div>
      )}

      {approvals.some((a) => a.status === "pending") && (
        <section className="card">
          <h2 className="card-title">Pending HITL Approvals</h2>
          {approvals
            .filter((a) => a.status === "pending")
            .map((apr) => (
              <div key={apr.approval_id} className="tool-step">
                <div className="form-row">
                  <strong className="grow">{approvalTitle(apr)}</strong>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={decidingId !== null}
                    onClick={() => void handleDecision(apr.approval_id, "approve")}
                  >
                    {decidingId === apr.approval_id ? "Running…" : "Approve & Run"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={decidingId !== null}
                    onClick={() => void handleDecision(apr.approval_id, "reject")}
                  >
                    Reject
                  </button>
                </div>
                <p className="brand-subtitle">{approvalDetail(apr)}</p>
              </div>
            ))}
        </section>
      )}
    </>
  );

  const renderComposer = () => (
    <footer className="composer-dock">
      <textarea
        aria-label="Message ADesk Operator"
        className="composer-textarea"
        value={promptInput}
        onChange={(e) => setPromptInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void handleSendMessage();
          }
        }}
        placeholder="Ask ADesk to inspect the board, correlate Confluence runbooks, or queue a change…"
      />
      <div className="composer-bar">
        <div className="form-row">
          <select
            aria-label="Routing tier"
            className="field-select"
            value={ollamaModels.length === 0 && routeTier.startsWith("local") ? "auto" : routeTier}
            onChange={(e) => setRouteTier(e.target.value as RouteTierChoice)}
          >
            <option value="auto">
              {ollamaModels.length > 0 ? "Auto (Hybrid Ladder)" : "Auto (Cloud Workers AI)"}
            </option>
            <option value="local_fast" disabled={ollamaModels.length === 0}>
              {ollamaModels.length > 0 ? "Local Fast (Ollama)" : "Local Fast (requires Ollama)"}
            </option>
            <option value="local_deep" disabled={ollamaModels.length === 0}>
              {ollamaModels.length > 0 ? "Local Deep (Ollama)" : "Local Deep (requires Ollama)"}
            </option>
            <option value="cloud_fast">Cloud Fast (Workers AI 8B)</option>
            <option value="cloud_heavy">Cloud Heavy (Workers AI 70B)</option>
          </select>
          {ollamaModels.length > 0 && (
            <select
              aria-label="Pin local Ollama model"
              className="field-select"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
            >
              <option value="">Auto Local Model</option>
              {ollamaModels.map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name}
                </option>
              ))}
            </select>
          )}
          <label className="brand-subtitle">
            <input
              type="checkbox"
              checked={includeAtlassianContext}
              onChange={(e) => setIncludeAtlassianContext(e.target.checked)}
            />{" "}
            Jira + Confluence
          </label>
        </div>
        <div className="form-row">
          {selectedIssueKey && (
            <button
              type="button"
              className="btn"
              disabled={sendingChat}
              onClick={() => void handleGuidedDiagnosis()}
            >
              Diagnose {selectedIssueKey}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={sendingChat || !promptInput.trim()}
            onClick={() => void handleSendMessage()}
          >
            {sendingChat ? "Routing…" : "Send"}
          </button>
        </div>
      </div>
    </footer>
  );

  const renderApprovalsSection = () => (
    <section className="card">
      <h2 className="card-title">HITL Approvals & Jira Audit</h2>
      <form className="form-row" onSubmit={(e) => void handleCreateApproval(e)}>
        <select
          aria-label="Action type"
          className="field-select"
          value={newActionType}
          onChange={(e) => setNewActionType(e.target.value as "shell" | "patch" | "deploy")}
        >
          <option value="shell">shell</option>
          <option value="patch">patch</option>
          <option value="deploy">deploy</option>
        </select>
        <input
          aria-label="Command"
          className="field-input field-input-mono grow"
          value={newCmd}
          onChange={(e) => setNewCmd(e.target.value)}
          placeholder="Command to queue"
        />
        <input
          aria-label="Summary"
          className="field-input grow"
          value={newSummary}
          onChange={(e) => setNewSummary(e.target.value)}
          placeholder="Summary"
        />
        <button type="submit" className="btn btn-primary" disabled={!selectedNodeId}>
          Queue
        </button>
      </form>

      <ul className="entry-list">
        {approvals.map((apr) => (
          <li key={apr.approval_id} className="approval-entry">
            <div className="form-row">
              <strong className="field-input-mono grow">{approvalTitle(apr)}</strong>
              <span
                className={`pill ${
                  apr.status === "executed" ? "pill-ok" : apr.status === "pending" ? "pill-warn" : "pill-danger"
                }`}
              >
                {apr.status}
              </span>
            </div>
            <p className="brand-subtitle">{approvalDetail(apr)}</p>
            {apr.execution_output && <pre className="code-block">{formatExecution(apr.execution_output)}</pre>}
            {apr.status === "pending" ? (
              <div className="form-row">
                <input
                  aria-label={`Reason for ${approvalTitle(apr)}`}
                  className="field-input grow"
                  value={decisionReasons[apr.approval_id] ?? ""}
                  onChange={(e) =>
                    setDecisionReasons((prev) => ({
                      ...prev,
                      [apr.approval_id]: e.target.value,
                    }))
                  }
                  placeholder="Rationale"
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={decidingId !== null}
                  onClick={() => void handleDecision(apr.approval_id, "approve")}
                >
                  {decidingId === apr.approval_id ? "Running…" : "Approve & Run"}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={decidingId !== null}
                  onClick={() => void handleDecision(apr.approval_id, "reject")}
                >
                  Reject
                </button>
              </div>
            ) : (
              <p className="brand-subtitle">
                {apr.status === "rejected" ? "Rejected by an operator" : "Approved by an operator"}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );

  const renderPairDialog = () => (
    <dialog ref={pairDialogRef} className="modal-dialog">
      <div className="card">
        <h2 className="card-title">Pair New Edge Board</h2>
        <p className="brand-subtitle">
          Issue a 10-minute one-time pairing code and run adesk_agent.py --pair on your board.
        </p>
        <div className="form-row">
          <input
            aria-label="Board display name"
            className="field-input grow"
            value={pairNodeName}
            onChange={(e) => setPairNodeName(e.target.value)}
          />
          <button type="button" className="btn btn-primary" onClick={() => void handleStartPairing()}>
            Issue Code
          </button>
        </div>
        {pairCodeResult && (
          <pre className="code-block">
            {`Code: ${pairCodeResult.code}\nExpires: ${pairCodeResult.expires_at}\n\n# Option 1 — Local Docker Node (Windows PowerShell)\n.\\scripts\\onboard-local-node.ps1 -PairCode ${pairCodeResult.code} -NodeName ${pairNodeName || "adesk-local-node"}\n\n# Option 2 — Local Docker Node (macOS / Linux)\n./scripts/onboard-local-node.sh ${pairCodeResult.code} ${pairNodeName || "adesk-local-node"}\n\n# Option 3 — Direct hardware\npython adesk_agent.py --pair ${pairCodeResult.code} --name ${pairNodeName || "adesk-local-node"}`}
          </pre>
        )}
        <div className="form-row">
          <button type="button" className="btn" onClick={() => pairDialogRef.current?.close()}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );

  // Arrow keys, Home and End move between tabs (WAI-ARIA tabs pattern).
  const handleTabKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length];
    next.focus();
    next.click();
  };

  // Compact Issue Panel layout inside Jira tickets
  if (surface === "issuePanel") {
    return (
      <main className="issue-cockpit">
        <header className="issue-banner issue-banner-pro">
          <div className="brand-cluster">
            <img src="./brand/adesk-icon.svg" alt="ADesk" className="brand-mark" />
            <div>
              <p className="mission-eyebrow">Edge operations desk</p>
              <h1 className="brand-title">
                {activeIssue ? activeIssue.key : "Issue Cockpit"}
                <span className="title-muted"> · ADesk EdgeOps</span>
              </h1>
              <p className="brand-subtitle">
                {activeNode
                  ? `${activeNode.name} · ${
                      telemetry
                        ? `CPU ${telemetry.cpu_percent.toFixed(0)}% · RAM ${telemetry.memory_percent.toFixed(0)}% · Disk ${telemetry.disk_percent.toFixed(0)}%`
                        : activeNode.connected
                          ? "Online"
                          : "Offline"
                    }`
                  : "No board paired"}
              </p>
            </div>
          </div>

          <div className="command-cluster">
            <select
              aria-label="Active edge board"
              className="field-select"
              value={selectedNodeId}
              onChange={(e) => {
                const id = e.target.value;
                setSelectedNodeId(id);
                if (id) void loadNodeContext(id);
              }}
            >
              {nodes.map((node) => (
                <option key={node.node_id} value={node.node_id}>
                  {nodeLabel(node)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!boardOnline || injectingFault}
              onClick={() => void handleInjectFault()}
            >
              {injectingFault ? "Injecting…" : "Inject Fault"}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={sendingChat || !selectedIssueKey}
              onClick={() => void handleGuidedDiagnosis()}
            >
              Diagnose
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!boardOnline || recoveringKiosk || !kioskDown}
              onClick={() => void handleRecoverKiosk()}
            >
              {recoveringKiosk ? "Recovering…" : "Recover"}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!selectedIssueKey}
              onClick={() => void handlePostToJira()}
            >
              Audit → Jira
            </button>
          </div>
        </header>

        <OpsStatusStrip cells={opsCells} />

        <IncidentMission
          headline={
            kioskDown
              ? "Service fault on edge board"
              : missionPhase === "recovered"
                ? "Recovery complete — post audit evidence"
                : "Standing by for edge incident"
          }
          subtitle={
            kioskDown
              ? "Authorize recovery only after Diagnose. Mutating actions stay gated."
              : "Inject a controlled fault, diagnose with live telemetry, authorize, execute, audit."
          }
          steps={missionSteps}
        />

        {statusBanner && (
          <div role="status" className="banner-ok">
            <span>{statusBanner}</span>
            <button type="button" className="btn btn-sm" onClick={() => setStatusBanner(null)}>
              OK
            </button>
          </div>
        )}

        {errorMsg && (
          <div role="alert" className="banner-error">
            <span>{errorMsg}</span>
            <button type="button" className="btn btn-sm" onClick={() => setErrorMsg(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className="tab-strip" role="tablist" aria-label="Issue Edge Views" onKeyDown={handleTabKey}>
          {(
            [
              ["diagnose", "Diagnose & Chat"],
              ["approvals", `HITL (${pendingCount})`],
              ["files", "Shell & Files"],
              ["context", `Runbooks (${runbooks.length})`],
            ] as Array<[IssuePanelTab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              id={`tab-${key}`}
              aria-controls="issue-tabpanel"
              aria-selected={issueTab === key}
              tabIndex={issueTab === key ? 0 : -1}
              className="tab-pill-btn"
              onClick={() => setIssueTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="skeleton" aria-busy="true" />
        ) : (
          <div id="issue-tabpanel" role="tabpanel" aria-labelledby={`tab-${issueTab}`} className="tab-panel">
            {issueTab === "diagnose" && (
              <>
                {renderChatFeed()}
                {renderComposer()}
              </>
            )}
            {issueTab === "approvals" && renderApprovalsSection()}
            {issueTab === "files" && (
              <section className="card">
                <form className="form-row" onSubmit={(e) => void handleRunShell(e)}>
                  <input
                    aria-label="Shell command"
                    className="field-input field-input-mono grow"
                    value={shellCmd}
                    onChange={(e) => setShellCmd(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={!activeNode?.connected || shellRunning}
                  >
                    Run
                  </button>
                </form>
                {shellLog.map((entry, idx) => (
                  <div key={idx} className="tool-step">
                    <strong>$ {entry.cmd}</strong>
                    <pre className="code-block">{entry.output}</pre>
                  </div>
                ))}
                <ul className="entry-list">
                  {wsEntries.slice(0, 10).map((entry) => (
                    <li key={entry.path}>
                      <button
                        type="button"
                        className="entry-btn"
                        onClick={() =>
                          entry.type === "dir"
                            ? void loadNodeContext(selectedNodeId, entry.path)
                            : void handleOpenFile(entry.path)
                        }
                      >
                        {entry.type === "dir" ? `[DIR] ${entry.name}` : entry.name}
                      </button>
                    </li>
                  ))}
                </ul>
                {selectedFile && <pre className="code-block">{selectedFile.content}</pre>}
              </section>
            )}
            {issueTab === "context" && (
              <section className="card">
                <h2 className="card-title">Work item graph ({teamworkGraph?.edges.length ?? 0} links)</h2>
                {teamworkGraph && teamworkGraph.edges.length > 0 ? (
                  teamworkGraph.edges.map((edge, idx) => (
                    <div key={idx} className="tool-step">
                      <strong>{edge.from}</strong> — {edge.relation} → <strong>{edge.to}</strong>
                    </div>
                  ))
                ) : (
                  <p className="brand-subtitle">No linked people, work items or runbooks yet.</p>
                )}
                <h2 className="card-title">Connected Confluence Runbooks</h2>
                {runbooks.map((rb) => (
                  <div key={rb.id} className="metric-tile">
                    <strong>
                      [{rb.spaceKey}] {rb.title}
                    </strong>
                    <p className="brand-subtitle">{rb.excerpt}</p>
                  </div>
                ))}
                <h2 className="card-title">Audit Trail ({auditEvents.length})</h2>
                {auditEvents.slice(0, 8).map((evt) => (
                  <div key={evt.event_id} className="tool-step">
                    {formatTime(evt.created_at)} · <strong>{evt.event_type}</strong> ({evt.status})
                  </div>
                ))}
              </section>
            )}
          </div>
        )}
        {renderPairDialog()}
      </main>
    );
  }

  // Full 3-column Corporate Operator Desk for jira:globalPage
  return (
    <div className={`desk-app ${inspectorOpen ? "" : "inspector-collapsed"}`}>
      <aside className="sidebar" aria-label="ADesk Sidebar">
        <div className="brand-stack">
          <picture>
            <source srcSet="./brand/adesk-logo-dark.svg" media="(prefers-color-scheme: dark)" />
            <img src="./brand/adesk-logo.svg" alt="ADesk" className="brand-lockup" />
          </picture>
          <p className="brand-subtitle">{activeIssue ? activeIssue.key : `Site ${siteId.slice(0, 8)}…`}</p>
        </div>

        <button type="button" className="btn btn-primary" onClick={() => void handleNewChat()}>
          + New Operator Chat
        </button>

        <h2 className="sidebar-section-label">Surfaces</h2>
        <ul className="nav-stack">
          {(
            [
              ["chat", "Desk Chat", null],
              ["shell", "Machine Shell", null],
              ["telemetry", "Board & Ollama", null],
              ["fleet", "Fleet", `${nodes.length}`],
              ["approvals", "Approvals & Audit", pendingCount > 0 ? `${pendingCount}` : null],
            ] as Array<[DeskView, string, string | null]>
          ).map(([key, label, badge]) => (
            <li key={key}>
              <button
                type="button"
                className={`nav-item-btn ${view === key ? "active" : ""}`}
                aria-current={view === key ? "page" : undefined}
                onClick={() => setView(key)}
              >
                <span>{label}</span>
                {badge && <span className={`pill ${key === "approvals" ? "pill-warn" : "pill-neutral"}`}>{badge}</span>}
              </button>
            </li>
          ))}
        </ul>

        <h2 className="sidebar-section-label">Conversations</h2>
        <ul className="chat-list">
          {chats.slice(0, 8).map((c) => (
            <li key={c.chat_id} className="chat-row">
              <button
                type="button"
                className={`chat-row-btn ${activeChatId === c.chat_id ? "active" : ""}`}
                onClick={() => {
                  setActiveChatId(c.chat_id);
                  setView("chat");
                  void loadChatMessages(c.chat_id);
                }}
              >
                {c.title}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                aria-label={armedDelete === c.chat_id ? `Confirm: delete ${c.title}` : `Delete ${c.title}`}
                onBlur={() => setArmedDelete(null)}
                onClick={() => void handleDeleteChat(c.chat_id)}
              >
                {armedDelete === c.chat_id ? "Delete?" : "×"}
              </button>
            </li>
          ))}
        </ul>

        <div className="sidebar-footer">
          <label className="sidebar-section-label" htmlFor="ticket-picker">
            Bound Jira Ticket
          </label>
          <select
            id="ticket-picker"
            className="field-select"
            value={selectedIssueKey}
            onChange={(e) => {
              const key = e.target.value;
              setSelectedIssueKey(key);
              void loadIssueScopedData(key);
            }}
          >
            <option value="">All site tickets</option>
            {recentIssues.map((item) => (
              <option key={item.key} value={item.key}>
                {item.key} · {item.summary.slice(0, 26)}
              </option>
            ))}
          </select>

          <label className="sidebar-section-label" htmlFor="node-picker">
            Active Edge Board
          </label>
          <select
            id="node-picker"
            className="field-select"
            value={selectedNodeId}
            onChange={(e) => {
              const id = e.target.value;
              setSelectedNodeId(id);
              if (id) void loadNodeContext(id);
            }}
          >
            {nodes.length === 0 && <option value="">No paired boards</option>}
            {nodes.map((node) => (
              <option key={node.node_id} value={node.node_id}>
                {nodeLabel(node)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setPairCodeResult(null);
              pairDialogRef.current?.showModal();
            }}
          >
            Pair New Board
          </button>
        </div>
      </aside>

      <main className="workstation">
        <header className="topbar">
          <div className="topbar-meta">
            <strong>{activeNode ? activeNode.name : "No board selected"}</strong>
            {activeNode && (
              <span className={`pill ${activeNode.connected ? "pill-ok" : "pill-danger"}`}>
                {activeNode.connected ? "Connected" : "Offline"}
              </span>
            )}
            {activeIssue && (
              <span className="route-badge">
                {activeIssue.key} · {activeIssue.status}
              </span>
            )}
          </div>
          <div className="topbar-meta">
            {selectedIssueKey && (
              <button type="button" className="btn btn-sm" onClick={() => void handlePostToJira()}>
                Post Evidence to {selectedIssueKey}
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={() => void refreshAll()}>
              Refresh
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setInspectorOpen((prev) => !prev)}
            >
              {inspectorOpen ? "Hide Inspector" : "Show Inspector"}
            </button>
          </div>
        </header>

        {statusBanner && (
          <div role="status" className="banner-ok">
            <span>{statusBanner}</span>
            <button type="button" className="btn btn-sm" onClick={() => setStatusBanner(null)}>
              OK
            </button>
          </div>
        )}

        {errorMsg && (
          <div role="alert" className="banner-error">
            <span>{errorMsg}</span>
            <button type="button" className="btn btn-sm" onClick={() => setErrorMsg(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className="main-scroll">
          {loading ? (
            <div className="metric-grid" aria-busy="true">
              <div className="skeleton" />
              <div className="skeleton" />
              <div className="skeleton" />
            </div>
          ) : (
            <>
              {view === "chat" && renderChatFeed()}

              {view === "shell" && (
                <section className="card">
                  <h2 className="card-title">Machine Shell ({activeNode?.name || "Disconnected"})</h2>
                  <form className="form-row" onSubmit={(e) => void handleRunShell(e)}>
                    <input
                      aria-label="Shell command"
                      className="field-input field-input-mono grow"
                      value={shellCmd}
                      onChange={(e) => setShellCmd(e.target.value)}
                      placeholder="uname -a, df -h, git status, or mutating command…"
                    />
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={!activeNode?.connected || shellRunning}
                    >
                      {shellRunning ? "Running…" : "Execute"}
                    </button>
                  </form>
                  {shellLog.length === 0 ? (
                    <div className="empty-state">
                      <p>Read-only diagnostics run immediately; mutating commands route to HITL approval.</p>
                    </div>
                  ) : (
                    shellLog.map((entry, idx) => (
                      <div key={idx} className="tool-step">
                        <strong>$ {entry.cmd}</strong>
                        <pre className="code-block">{entry.output}</pre>
                      </div>
                    ))
                  )}
                </section>
              )}

              {view === "telemetry" && (
                <section className="card">
                  <h2 className="card-title">Board Telemetry & Local Ollama</h2>
                  {telemetry ? (
                    <div className="metric-grid">
                      <div className="metric-tile">
                        <div className="metric-label">Host</div>
                        <div className="metric-value">{telemetry.hostname}</div>
                        <div className="metric-sub">
                          {telemetry.os} · {telemetry.arch}
                        </div>
                      </div>
                      <div className="metric-tile">
                        <div className="metric-label">CPU & Uptime</div>
                        <div className="metric-value">{telemetry.cpu_percent.toFixed(1)}%</div>
                        <div className="metric-sub">Up {formatUptime(telemetry.uptime_seconds)}</div>
                      </div>
                      <div className="metric-tile">
                        <div className="metric-label">Memory</div>
                        <div className="metric-value">{telemetry.memory_percent.toFixed(1)}%</div>
                        <div className="metric-sub">
                          {telemetry.memory_used_mb} / {telemetry.memory_total_mb} MB
                        </div>
                      </div>
                      <div className="metric-tile">
                        <div className="metric-label">GPU</div>
                        <div className="metric-value">{telemetry.gpu?.name || "None"}</div>
                        <div className="metric-sub">{telemetry.gpu?.vendor || "CPU host"}</div>
                      </div>
                    </div>
                  ) : (
                    <div className="empty-state">
                      <p>Connect an online board to inspect live telemetry.</p>
                    </div>
                  )}

                  <h3 className="card-title">Installed Ollama Models ({ollamaModels.length})</h3>
                  {ollamaModels.length === 0 ? (
                    <p className="brand-subtitle">No local Ollama models detected on this node.</p>
                  ) : (
                    <div className="data-table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th scope="col">Model</th>
                            <th scope="col">Parameters</th>
                            <th scope="col">Quantization</th>
                            <th scope="col">Size (MB)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {ollamaModels.map((m) => (
                            <tr key={m.name}>
                              <td className="field-input-mono">{m.name}</td>
                              <td>{m.parameter_size || "—"}</td>
                              <td>{m.quantization || "—"}</td>
                              <td>{m.size_mb}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}

              {view === "fleet" && (
                <section className="card">
                  <div className="form-row">
                    <h2 className="card-title grow">Paired Edge Fleet</h2>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        setPairCodeResult(null);
                        pairDialogRef.current?.showModal();
                      }}
                    >
                      Pair Edge Board
                    </button>
                  </div>
                  {nodes.length === 0 ? (
                    <div className="empty-state">
                      <p>No edge boards paired yet. Issue a one-time pairing code to connect your hardware.</p>
                    </div>
                  ) : (
                    <div className="data-table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th scope="col">Name</th>
                            <th scope="col">Node ID</th>
                            <th scope="col">Platform</th>
                            <th scope="col">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {nodes.map((n) => (
                            <tr key={n.node_id}>
                              <td>
                                {n.name}
                                {n.shared && <div className="brand-subtitle">Shared evaluation node</div>}
                              </td>
                              <td className="field-input-mono">{n.node_id}</td>
                              <td>
                                {n.platform} ({n.arch})
                              </td>
                              <td>
                                <span className={`pill ${n.connected ? "pill-ok" : "pill-danger"}`}>
                                  {n.connected ? "Online" : "Offline"}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              )}

              {view === "approvals" && (
                <>
                  {renderApprovalsSection()}
                  <section className="card">
                    <h3 className="card-title">Audit Trail ({auditEvents.length})</h3>
                    <div className="data-table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th scope="col">Time</th>
                            <th scope="col">Event</th>
                            <th scope="col">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {auditEvents.slice(0, 15).map((evt) => (
                            <tr key={evt.event_id}>
                              <td>{formatTime(evt.created_at)}</td>
                              <td>{evt.event_type}</td>
                              <td>{evt.status}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                </>
              )}
            </>
          )}
        </div>

        {view === "chat" && renderComposer()}
      </main>

      {inspectorOpen && (
        <aside className="inspector" aria-label="Live Board Inspector">
          <h2 className="sidebar-section-label">Live Board Context</h2>
          {telemetry ? (
            <div className="metric-grid">
              <div className="metric-tile">
                <div className="metric-label">CPU</div>
                <div className="metric-value">{telemetry.cpu_percent.toFixed(1)}%</div>
              </div>
              <div className="metric-tile">
                <div className="metric-label">RAM</div>
                <div className="metric-value">{telemetry.memory_percent.toFixed(1)}%</div>
              </div>
              <div className="metric-tile">
                <div className="metric-label">Disk</div>
                <div className="metric-value">{telemetry.disk_percent.toFixed(1)}%</div>
              </div>
              <div className="metric-tile">
                <div className="metric-label">Ollama</div>
                <div className="metric-value">{ollamaModels.length}</div>
              </div>
            </div>
          ) : (
            <p className="brand-subtitle">Board offline or no telemetry yet.</p>
          )}

          {activeIssue && (
            <div className="metric-tile">
              <div className="metric-label">Jira Issue</div>
              <div className="msg-role">
                {activeIssue.key} · {activeIssue.status}
              </div>
              <div className="brand-subtitle">{activeIssue.summary}</div>
            </div>
          )}

          <div className="form-row">
            <h2 className="sidebar-section-label grow">Workspace ({wsPath})</h2>
            {selectedNodeId && wsPath !== "." && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadNodeContext(selectedNodeId, ".")}
              >
                Root
              </button>
            )}
          </div>
          <ul className="entry-list">
            {wsEntries.slice(0, 12).map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  className="entry-btn"
                  onClick={() =>
                    entry.type === "dir"
                      ? void loadNodeContext(selectedNodeId, entry.path)
                      : void handleOpenFile(entry.path)
                  }
                >
                  {entry.type === "dir" ? `[DIR] ${entry.name}` : entry.name}
                </button>
              </li>
            ))}
          </ul>
          {selectedFile && <pre className="code-block">{selectedFile.content}</pre>}

          <h2 className="sidebar-section-label">Confluence Runbooks ({runbooks.length})</h2>
          {runbooks.length === 0 ? (
            <p className="brand-subtitle">No matching Confluence runbooks.</p>
          ) : (
            <ul className="entry-list">
              {runbooks.map((rb) => (
                <li key={rb.id} className="metric-tile">
                  <div className="msg-role">
                    [{rb.spaceKey}] {rb.title}
                  </div>
                </li>
              ))}
            </ul>
          )}

          <h2 className="sidebar-section-label">
            Work item graph ({teamworkGraph?.edges.length ?? 0})
          </h2>
          {teamworkGraph && teamworkGraph.edges.length > 0 ? (
            <ul className="entry-list">
              {teamworkGraph.edges.slice(0, 6).map((edge, idx) => (
                <li key={idx} className="metric-tile">
                  <div className="brand-subtitle">
                    {edge.relation}: {edge.to}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="brand-subtitle">No graph edges for active ticket.</p>
          )}
        </aside>
      )}

      <DeskGuide onNavigate={setView} />
      {renderPairDialog()}
    </div>
  );
}
