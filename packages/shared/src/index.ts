export interface ApiErrorDetail {
  code: string;
  message: string;
  field: string | null;
  retryable: boolean;
}

export interface ApiMeta {
  request_id: string;
}

export interface ApiSuccess<T> {
  ok: true;
  data: T;
  meta: ApiMeta;
}

export interface ApiError {
  ok: false;
  error: ApiErrorDetail;
  meta: ApiMeta;
}

export interface RelayFrameRequest {
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface RelayFrameResponse {
  id: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  stream?: boolean;
  chunk?: string;
  end?: boolean;
  error?: string;
}

export interface NodeSummary {
  node_id: string;
  site_id: string;
  name: string;
  platform: string;
  arch: string;
  connected: boolean;
  last_seen_at: string | null;
  created_at: string;
}

export interface NodeTelemetry {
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

export type ApprovalStatus = "pending" | "approved" | "rejected" | "executed" | "failed";

export interface ApprovalRecord {
  approval_id: string;
  site_id: string;
  node_id: string;
  issue_key: string | null;
  action_type: "shell" | "patch" | "deploy";
  command: string;
  summary: string;
  requested_by: string;
  status: ApprovalStatus;
  decided_by: string | null;
  decision_reason: string | null;
  execution_output: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalDecision {
  decision: "approve" | "reject";
  reason?: string;
}

export interface AuditEvent {
  event_id: string;
  site_id: string;
  node_id: string | null;
  issue_key: string | null;
  actor: string;
  event_type: string;
  status: string;
  detail_json: string;
  created_at: string;
}
