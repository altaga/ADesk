-- ADesk Operator Desk Conversations Schema (D1)

CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  node_id TEXT,
  issue_key TEXT,
  title TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chats_site_updated ON chats (site_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  message_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  route_tier TEXT,
  model_used TEXT,
  latency_ms INTEGER,
  tool_steps_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_chat ON chat_messages (chat_id, site_id, created_at ASC);
