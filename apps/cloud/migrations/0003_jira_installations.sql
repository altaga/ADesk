-- ADesk Jira installation tracking for A2A agent lifecycle events.
-- cloud_id is the Atlassian site identifier (matches nodes.site_id).

CREATE TABLE IF NOT EXISTS jira_installations (
  installation_id TEXT PRIMARY KEY,
  cloud_id TEXT NOT NULL UNIQUE,
  site_url TEXT,
  product_type TEXT NOT NULL DEFAULT 'jira',
  installed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jira_installations_cloud_id ON jira_installations (cloud_id);
