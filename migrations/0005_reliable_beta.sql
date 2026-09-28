-- Durable intake, delivery, operational recovery, and observable onboarding.
CREATE TABLE inbound_jobs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_inbound_recovery ON inbound_jobs(status, updated_at);
ALTER TABLE conversations ADD COLUMN owner_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN processing_job_id TEXT;
ALTER TABLE conversations ADD COLUMN processing_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE conversations ADD COLUMN handover_at INTEGER;
ALTER TABLE conversations ADD COLUMN resolved_at INTEGER;
ALTER TABLE conversations ADD COLUMN resolution TEXT;
ALTER TABLE messages ADD COLUMN delivery_status TEXT;
ALTER TABLE messages ADD COLUMN delivery_error TEXT;
ALTER TABLE messages ADD COLUMN operation_key TEXT;
ALTER TABLE messages ADD COLUMN media_type TEXT;
CREATE UNIQUE INDEX idx_message_operation ON messages(operation_key) WHERE operation_key IS NOT NULL;
CREATE TABLE outbound_messages (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE, job_id TEXT,
  recipient TEXT NOT NULL, body TEXT NOT NULL, role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', wa_message_id TEXT, error TEXT,
  owner_version INTEGER, expected_status TEXT, notification INTEGER NOT NULL DEFAULT 0,
  template_name TEXT, template_language TEXT, template_params TEXT,
  locked_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE send_requests (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL, body_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX idx_outbound_status ON outbound_messages(status, updated_at);
CREATE INDEX idx_outbound_job ON outbound_messages(job_id);
CREATE TABLE handover_intents (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL, owner_version INTEGER NOT NULL, reason TEXT NOT NULL, reply TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_outbound_wa ON outbound_messages(wa_message_id) WHERE wa_message_id IS NOT NULL;
CREATE TABLE delivery_receipts (
  wa_message_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  status TEXT NOT NULL, error TEXT, occurred_at INTEGER NOT NULL
);
CREATE TABLE quota_claims (
  message_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE operational_events (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id TEXT, job_id TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL,
  resolved_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX idx_ops_tenant ON operational_events(tenant_id, resolved_at, created_at);
CREATE TABLE usage_events (
  id TEXT PRIMARY KEY, tenant_id TEXT REFERENCES tenants(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, source TEXT NOT NULL, billing TEXT NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX idx_usage_events ON usage_events(tenant_id, created_at);
ALTER TABLE documents ADD COLUMN status TEXT NOT NULL DEFAULT 'ready';
ALTER TABLE documents ADD COLUMN error TEXT;
ALTER TABLE documents ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE documents ADD COLUMN updated_at INTEGER;
ALTER TABLE documents ADD COLUMN indexed_at INTEGER;
ALTER TABLE documents ADD COLUMN reviewed_at INTEGER;
ALTER TABLE documents ADD COLUMN replaces_id TEXT;
ALTER TABLE documents ADD COLUMN index_lease_until INTEGER NOT NULL DEFAULT 0;
UPDATE documents SET updated_at = created_at, indexed_at = created_at, reviewed_at = created_at;
CREATE INDEX idx_documents_status ON documents(tenant_id, status);
ALTER TABLE chunks ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
UPDATE documents SET status = 'superseded' WHERE rowid NOT IN
  (SELECT MIN(rowid) FROM documents GROUP BY tenant_id, content_hash);
UPDATE chunks SET active = 0 WHERE document_id IN (SELECT id FROM documents WHERE status = 'superseded');
CREATE UNIQUE INDEX idx_document_content_active ON documents(tenant_id, content_hash) WHERE status != 'superseded';
ALTER TABLE leads ADD COLUMN status TEXT NOT NULL DEFAULT 'new';
ALTER TABLE leads ADD COLUMN updated_at INTEGER;
ALTER TABLE leads ADD COLUMN sale_value REAL;
-- Preserve historical duplicate rows for review; all new captures update the oldest lead in a thread.
CREATE INDEX idx_lead_conversation ON leads(tenant_id, conversation_id, created_at);
ALTER TABLE tenants ADD COLUMN wa_verified_at INTEGER;
ALTER TABLE tenants ADD COLUMN wa_config_checked_at INTEGER;
ALTER TABLE tenants ADD COLUMN provider_verified_at INTEGER;
ALTER TABLE tenants ADD COLUMN wa_test_received_at INTEGER;
ALTER TABLE tenants ADD COLUMN escalation_template TEXT;
ALTER TABLE tenants ADD COLUMN escalation_template_language TEXT NOT NULL DEFAULT 'id';
ALTER TABLE tenants ADD COLUMN monthly_revenue REAL;
ALTER TABLE tenants ADD COLUMN input_cost_per_million REAL;
ALTER TABLE tenants ADD COLUMN output_cost_per_million REAL;
ALTER TABLE tenants ADD COLUMN embedding_cost_per_million REAL;
CREATE TABLE beta_requests (
  id TEXT PRIMARY KEY, company TEXT NOT NULL, name TEXT NOT NULL, contact TEXT NOT NULL,
  plan TEXT, message TEXT, status TEXT NOT NULL DEFAULT 'new', created_at INTEGER NOT NULL
);
