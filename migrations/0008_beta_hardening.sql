-- Beta hardening: recoverable tenant deletion, an audit trail, follow-up notes
-- on the sales pipeline, and named agents on outgoing messages.

-- Deleting a paying client used to be irreversible. The row is now tombstoned
-- and purged by the nightly sweep after 30 days, so a misclick is recoverable.
ALTER TABLE tenants ADD COLUMN deleted_at INTEGER;
CREATE INDEX idx_tenant_deleted ON tenants(deleted_at);

-- Who did what, for the actions that destroy data or change what a client pays.
CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  tenant_id TEXT,
  target TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_audit_recent ON audit_log(created_at DESC);
CREATE INDEX idx_audit_tenant ON audit_log(tenant_id, created_at DESC);

-- The beta queue is a sales pipeline, so it needs somewhere to record what
-- happened on the call.
ALTER TABLE beta_requests ADD COLUMN notes TEXT;
ALTER TABLE beta_requests ADD COLUMN updated_at INTEGER;

-- A tenant key is shared by a whole team, so the transcript could only ever
-- say "Agent". The console now names whoever is at the keyboard.
ALTER TABLE messages ADD COLUMN agent_name TEXT;
ALTER TABLE outbound_messages ADD COLUMN agent_name TEXT;
