-- ADesk Control Plane Schema (D1)

CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'unknown',
  arch TEXT NOT NULL DEFAULT 'unknown',
  token_hash TEXT NOT NULL,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_site_id ON nodes (site_id);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_node_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_site_id ON pairing_codes (site_id);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  issue_key TEXT,
  action_type TEXT NOT NULL,
  command TEXT NOT NULL,
  summary TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT,
  decision_reason TEXT,
  execution_output TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approvals_site_status ON approvals (site_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  node_id TEXT,
  issue_key TEXT,
  actor TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_site_created ON audit_events (site_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_issue_key ON audit_events (site_id, issue_key, created_at DESC);

CREATE TABLE IF NOT EXISTS used_nonces (
  nonce_key TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_used_nonces_expires ON used_nonces (expires_at);
