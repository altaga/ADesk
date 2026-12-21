import api, { route } from "@forge/api";

type AsAppFetchMethods = ReturnType<typeof api.asApp>;

export interface JiraIssueContext {
  key: string;
  summary: string;
  status: string;
  issueType: string;
  priority: string | null;
  projectKey: string;
  assigneeName: string | null;
  reporterName?: string | null;
  descriptionText: string;
  linkedIssues?: Array<{ key: string; relationship: string; summary: string }>;
}

export interface ConfluenceRunbookHit {
  id: string;
  title: string;
  spaceKey: string;
  url: string;
  excerpt: string;
}

export interface TeamworkGraphEdge {
  from: string;
  to: string;
  relation: string;
}

export interface TeamworkGraphContext {
  cloudId: string;
  graphGatewayStatus: "ok" | "unavailable";
  tenantName: string | null;
  stakeholders: Array<{ role: string; displayName: string }>;
  linkedIssues: Array<{ key: string; relationship: string; summary: string }>;
  runbooks: ConfluenceRunbookHit[];
  edges: TeamworkGraphEdge[];
}

function extractAdfPlainText(node: unknown): string {
  if (!node || typeof node !== "object") {
    return "";
  }
  const rec = node as { text?: unknown; content?: unknown };
  const chunks: string[] = [];
  if (typeof rec.text === "string") {
    chunks.push(rec.text);
  }
  if (Array.isArray(rec.content)) {
    for (const child of rec.content) {
      const inner = extractAdfPlainText(child);
      if (inner) {
        chunks.push(inner);
      }
    }
  }
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

export async function getJiraIssueContext(issueKey: string): Promise<JiraIssueContext | null> {
  if (!issueKey) {
    return null;
  }
  const resp = await api
    .asUser()
    .requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=summary,status,issuetype,priority,project,assignee,reporter,description,issuelinks`,
      {
        headers: { Accept: "application/json" },
      },
    );

  if (!resp.ok) {
    return null;
  }
  const data = (await resp.json()) as {
    key?: string;
    fields?: {
      summary?: string;
      status?: { name?: string };
      issuetype?: { name?: string };
      priority?: { name?: string } | null;
      project?: { key?: string };
      assignee?: { displayName?: string } | null;
      reporter?: { displayName?: string } | null;
      description?: unknown;
      issuelinks?: Array<{
        type?: { inward?: string; outward?: string };
        inwardIssue?: { key?: string; fields?: { summary?: string } };
        outwardIssue?: { key?: string; fields?: { summary?: string } };
      }>;
    };
  };

  const linkedIssues: Array<{ key: string; relationship: string; summary: string }> = [];
  for (const link of data.fields?.issuelinks ?? []) {
    if (link.inwardIssue?.key) {
      linkedIssues.push({
        key: link.inwardIssue.key,
        relationship: link.type?.inward ?? "relates to",
        summary: link.inwardIssue.fields?.summary ?? "",
      });
    } else if (link.outwardIssue?.key) {
      linkedIssues.push({
        key: link.outwardIssue.key,
        relationship: link.type?.outward ?? "relates to",
        summary: link.outwardIssue.fields?.summary ?? "",
      });
    }
  }

  return {
    key: data.key ?? issueKey,
    summary: data.fields?.summary ?? "",
    status: data.fields?.status?.name ?? "Unknown",
    issueType: data.fields?.issuetype?.name ?? "Task",
    priority: data.fields?.priority?.name ?? null,
    projectKey: data.fields?.project?.key ?? "",
    assigneeName: data.fields?.assignee?.displayName ?? null,
    reporterName: data.fields?.reporter?.displayName ?? null,
    descriptionText: extractAdfPlainText(data.fields?.description).slice(0, 1200),
    linkedIssues,
  };
}

export async function listRecentJiraIssues(limit = 15): Promise<JiraIssueContext[]> {
  const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 25);
  const jql = "ORDER BY updated DESC";
  const fields = "summary,status,issuetype,priority,project,assignee";

  let resp = await api
    .asUser()
    .requestJira(route`/rest/api/3/search/jql?jql=${jql}&maxResults=${safeLimit}&fields=${fields}`, {
      headers: { Accept: "application/json" },
    });

  if (!resp.ok) {
    resp = await api
      .asUser()
      .requestJira(route`/rest/api/3/search?jql=${jql}&maxResults=${safeLimit}&fields=${fields}`, {
        headers: { Accept: "application/json" },
      });
  }

  if (!resp.ok) {
    return [];
  }

  const data = (await resp.json()) as {
    issues?: Array<{
      key?: string;
      fields?: {
        summary?: string;
        status?: { name?: string };
        issuetype?: { name?: string };
        priority?: { name?: string } | null;
        project?: { key?: string };
        assignee?: { displayName?: string } | null;
      };
    }>;
  };

  return (data.issues ?? [])
    .filter((item) => Boolean(item.key))
    .map((item) => ({
      key: item.key!,
      summary: item.fields?.summary ?? "",
      status: item.fields?.status?.name ?? "Unknown",
      issueType: item.fields?.issuetype?.name ?? "Task",
      priority: item.fields?.priority?.name ?? null,
      projectKey: item.fields?.project?.key ?? "",
      assigneeName: item.fields?.assignee?.displayName ?? null,
      descriptionText: "",
    }));
}

async function runConfluenceSearch(
  requester: () => AsAppFetchMethods,
  queryText: string,
): Promise<ConfluenceRunbookHit[]> {
  const tokens = queryText
    .replace(/[^\p{L}\p{N}\s_-]/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 3)
    .slice(0, 4);

  const cql =
    tokens.length > 0
      ? `type=page AND (${tokens.map((t) => `text ~ "${t}"`).join(" OR ")})`
      : "type=page ORDER BY lastmodified DESC";

  let resp: Awaited<ReturnType<AsAppFetchMethods["requestConfluence"]>>;
  try {
    resp = await requester().requestConfluence(route`/wiki/rest/api/content/search?cql=${cql}&limit=5`, {
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    // Forge shows its consent screen from this error, so it must reach the platform.
    if ((err as Error | undefined)?.name === "NEEDS_AUTHENTICATION_ERR") throw err;
    // A site without Confluence still gets its diagnosis, without runbooks.
    return [];
  }

  if (!resp.ok) {
    return [];
  }

  const data = (await resp.json()) as {
    results?: Array<{
      id?: string;
      title?: string;
      excerpt?: string;
      space?: { key?: string };
      _links?: { webui?: string };
    }>;
    _links?: { base?: string };
  };

  const base = data._links?.base ?? "";
  return (data.results ?? []).map((item) => ({
    id: item.id ?? "",
    title: item.title ?? "Untitled page",
    spaceKey: item.space?.key ?? "",
    url: item._links?.webui ? `${base}${item._links.webui}` : "",
    excerpt: (item.excerpt ?? "").replace(/<[^>]+>/g, "").slice(0, 240),
  }));
}

export async function searchConfluenceRunbooks(queryText: string): Promise<ConfluenceRunbookHit[]> {
  return runConfluenceSearch(() => api.asUser(), queryText);
}

export async function searchConfluenceRunbooksAsApp(queryText: string): Promise<ConfluenceRunbookHit[]> {
  return runConfluenceSearch(() => api.asApp(), queryText);
}

export async function getTeamworkGraphContext(
  cloudId: string,
  issueKey?: string | null,
): Promise<TeamworkGraphContext> {
  const [issue, tenantResp] = await Promise.all([
    issueKey ? getJiraIssueContext(issueKey) : Promise.resolve(null),
    api
      .asUser()
      .requestGraph(
        `query ADeskTenantGraph($cloudId: ID!) {
          tenantContexts(cloudIds: [$cloudId]) {
            hostName
            orgId
          }
        }`,
        { cloudId },
      )
      .catch(() => null),
  ]);

  let tenantName: string | null = null;
  let graphGatewayStatus: "ok" | "unavailable" = "unavailable";

  if (tenantResp && tenantResp.ok) {
    const graphBody = (await tenantResp.json().catch(() => null)) as {
      data?: { tenantContexts?: Array<{ hostName?: string | null }> };
    } | null;
    tenantName = graphBody?.data?.tenantContexts?.[0]?.hostName ?? null;
    if (graphBody?.data) {
      graphGatewayStatus = "ok";
    }
  }

  const runbooks = await searchConfluenceRunbooks(issue?.summary || "runbook");

  const stakeholders: Array<{ role: string; displayName: string }> = [];
  if (issue?.assigneeName) {
    stakeholders.push({ role: "Assignee", displayName: issue.assigneeName });
  }
  if (issue?.reporterName) {
    stakeholders.push({ role: "Reporter", displayName: issue.reporterName });
  }

  const edges: TeamworkGraphEdge[] = [];
  const rootLabel = issue ? `jira:${issue.key}` : `site:${tenantName ?? cloudId}`;
  for (const person of stakeholders) {
    edges.push({ from: rootLabel, to: `user:${person.displayName}`, relation: person.role.toLowerCase() });
  }
  for (const linked of issue?.linkedIssues ?? []) {
    edges.push({ from: rootLabel, to: `jira:${linked.key}`, relation: linked.relationship });
  }
  for (const rb of runbooks) {
    edges.push({ from: rootLabel, to: `confluence:${rb.spaceKey}/${rb.title}`, relation: "documented_by" });
  }

  return {
    cloudId,
    graphGatewayStatus,
    tenantName,
    stakeholders,
    linkedIssues: issue?.linkedIssues ?? [],
    runbooks,
    edges,
  };
}

export async function postJiraAuditComment(issueKey: string, commentBody: string): Promise<boolean> {
  if (!issueKey) {
    return false;
  }
  const resp = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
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
            content: [{ type: "text", text: commentBody }],
          },
        ],
      },
    }),
  });
  return resp.ok;
}

async function postStructuredCommentWith(
  requester: () => AsAppFetchMethods,
  issueKey: string,
  params: {
    nodeName: string;
    telemetrySummary: string[];
    diagnosticText: string;
    runbooks: ConfluenceRunbookHit[];
  },
): Promise<boolean> {
  if (!issueKey) {
    return false;
  }

  const contentBlocks: Array<Record<string, unknown>> = [
    {
      type: "heading",
      attrs: { level: 3 },
      content: [{ type: "text", text: `ADesk Edge Evidence — ${params.nodeName}` }],
    },
  ];

  if (params.telemetrySummary.length > 0) {
    contentBlocks.push({
      type: "bulletList",
      content: params.telemetrySummary.map((line) => ({
        type: "listItem",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: line }],
          },
        ],
      })),
    });
  }

  if (params.diagnosticText.trim()) {
    contentBlocks.push({
      type: "codeBlock",
      attrs: { language: "text" },
      content: [{ type: "text", text: params.diagnosticText.trim().slice(0, 8000) }],
    });
  }

  if (params.runbooks.length > 0) {
    contentBlocks.push({
      type: "paragraph",
      content: [
        {
          type: "text",
          text: `Related Confluence Runbooks: ${params.runbooks.map((r) => `[${r.spaceKey}] ${r.title}`).join(" · ")}`,
        },
      ],
    });
  }

  const resp = await requester().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      body: {
        type: "doc",
        version: 1,
        content: contentBlocks,
      },
    }),
  });
  return resp.ok;
}

export async function postStructuredDiagnosticComment(
  issueKey: string,
  params: {
    nodeName: string;
    telemetrySummary: string[];
    diagnosticText: string;
    runbooks: ConfluenceRunbookHit[];
  },
): Promise<boolean> {
  return postStructuredCommentWith(() => api.asUser(), issueKey, params);
}

export async function postStructuredDiagnosticCommentAsApp(
  issueKey: string,
  params: {
    nodeName: string;
    telemetrySummary: string[];
    diagnosticText: string;
    runbooks: ConfluenceRunbookHit[];
  },
): Promise<boolean> {
  return postStructuredCommentWith(() => api.asApp(), issueKey, params);
}

async function transitionJiraIssueWith(
  requester: () => AsAppFetchMethods,
  issueKey: string,
  targetCategory: "indeterminate" | "done",
  onlyFromCategory?: "new",
): Promise<boolean> {
  if (!issueKey) return false;
  try {
    const statusResp = await requester().requestJira(
      route`/rest/api/3/issue/${issueKey}?fields=status`,
      { headers: { Accept: "application/json" } },
    );
    if (statusResp.ok) {
      const statusData = (await statusResp.json()) as {
        fields?: { status?: { statusCategory?: { key?: string } } };
      };
      const currentCategory = statusData.fields?.status?.statusCategory?.key;
      if (currentCategory === targetCategory) {
        return true;
      }
      if (onlyFromCategory && currentCategory !== onlyFromCategory) {
        return false;
      }
    }

    const trResp = await requester().requestJira(
      route`/rest/api/3/issue/${issueKey}/transitions`,
      { headers: { Accept: "application/json" } },
    );
    if (!trResp.ok) return false;
    const trData = (await trResp.json()) as {
      transitions?: Array<{
        id?: string;
        name?: string;
        to?: { statusCategory?: { key?: string } };
      }>;
    };
    const transitions = trData.transitions ?? [];
    const pattern =
      targetCategory === "indeterminate"
        ? /\b(in progress|working|active|en progreso|en curso)\b/i
        : /\b(done|resolved|closed|resuelto|cerrado)\b/i;
    const match =
      transitions.find((t) => t.to?.statusCategory?.key === targetCategory) ??
      transitions.find((t) => pattern.test(t.name ?? ""));
    if (!match?.id) return false;

    const doTr = await requester().requestJira(
      route`/rest/api/3/issue/${issueKey}/transitions`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ transition: { id: match.id } }),
      },
    );
    return doTr.ok;
  } catch {
    return false;
  }
}

export async function transitionJiraIssue(
  issueKey: string,
  targetCategory: "indeterminate" | "done",
  onlyFromCategory?: "new",
): Promise<boolean> {
  return transitionJiraIssueWith(() => api.asUser(), issueKey, targetCategory, onlyFromCategory);
}

export async function transitionJiraIssueAsApp(
  issueKey: string,
  targetCategory: "indeterminate" | "done",
  onlyFromCategory?: "new",
): Promise<boolean> {
  return transitionJiraIssueWith(() => api.asApp(), issueKey, targetCategory, onlyFromCategory);
}

export interface AssignableJiraUser {
  accountId: string;
  displayName: string;
  accountType: string;
  active?: boolean;
}

async function findAssignableAccountWith(
  requester: () => AsAppFetchMethods,
  projectKey: string,
  target: string,
): Promise<AssignableJiraUser | null> {
  const cleanedTarget = target.trim();
  if (!projectKey || !cleanedTarget) return null;

  try {
    const resp = await requester().requestJira(
      route`/rest/api/3/user/assignable/search?project=${projectKey}&maxResults=50`,
      { headers: { Accept: "application/json" } },
    );
    if (!resp.ok) return null;
    const users = (await resp.json()) as AssignableJiraUser[];
    const activeUsers = (users ?? []).filter((u) => u.accountId && u.active !== false);
    const low = cleanedTarget.toLowerCase();

    if (low === "edgeops" || low === "adesk edgeops") {
      return (
        activeUsers.find(
          (u) => u.accountType === "app" && /\b(adesk\s+edgeops|edgeops)\b/i.test(u.displayName ?? ""),
        ) ?? null
      );
    }

    if (low === "field_tech" || low === "field_engineer" || low === "human") {
      const configuredId = (process.env.ADESK_FIELD_TECH_ACCOUNT_ID ?? "").trim();
      if (configuredId) {
        const hit = activeUsers.find((u) => u.accountId === configuredId);
        if (hit) return hit;
      }
      const projResp = await requester().requestJira(
        route`/rest/api/3/project/${projectKey}`,
        { headers: { Accept: "application/json" } },
      );
      if (projResp.ok) {
        const proj = (await projResp.json()) as {
          lead?: { accountId?: string; displayName?: string; active?: boolean };
        };
        if (proj.lead?.accountId && proj.lead.active !== false) {
          const leadHit = activeUsers.find((u) => u.accountId === proj.lead?.accountId);
          return (
            leadHit ?? {
              accountId: proj.lead.accountId,
              displayName: proj.lead.displayName ?? "Field Engineer",
              accountType: "atlassian",
            }
          );
        }
      }
      return (
        activeUsers.find(
          (u) => u.accountType === "atlassian" && !/(bot|bitbucket)/i.test(u.displayName ?? ""),
        ) ?? null
      );
    }

    return (
      activeUsers.find((u) => u.accountId === cleanedTarget) ??
      activeUsers.find((u) => (u.displayName ?? "").toLowerCase().includes(low)) ??
      null
    );
  } catch {
    return null;
  }
}

async function assignJiraIssueWith(
  requester: () => AsAppFetchMethods,
  issueKey: string,
  accountId: string | null,
): Promise<boolean> {
  if (!issueKey) return false;
  try {
    const resp = await requester().requestJira(
      route`/rest/api/3/issue/${issueKey}/assignee`,
      {
        method: "PUT",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ accountId }),
      },
    );
    return resp.ok;
  } catch {
    return false;
  }
}

export async function findAssignableAccount(
  projectKey: string,
  target: string,
): Promise<AssignableJiraUser | null> {
  return findAssignableAccountWith(() => api.asUser(), projectKey, target);
}

export async function findAssignableAccountAsApp(
  projectKey: string,
  target: string,
): Promise<AssignableJiraUser | null> {
  return findAssignableAccountWith(() => api.asApp(), projectKey, target);
}

export async function assignJiraIssue(
  issueKey: string,
  accountId: string | null,
): Promise<boolean> {
  return assignJiraIssueWith(() => api.asUser(), issueKey, accountId);
}

export async function assignJiraIssueAsApp(
  issueKey: string,
  accountId: string | null,
): Promise<boolean> {
  return assignJiraIssueWith(() => api.asApp(), issueKey, accountId);
}
