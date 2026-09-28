-- Self-serve onboarding and the billing record that follows it.

-- Tenants created by the prospect rather than by an admin. The flag stays on
-- the row so the console can tell a trial apart from a sold account, and so a
-- trial can be expired without touching paying clients.
ALTER TABLE tenants ADD COLUMN source TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE tenants ADD COLUMN trial_ends_at INTEGER;
-- Who signed up, so a second attempt from the same person returns them to the
-- account they already have instead of stranding the first one.
ALTER TABLE tenants ADD COLUMN signup_contact TEXT;
CREATE INDEX idx_tenant_signup_contact ON tenants(signup_contact);

-- Invoices are recorded here rather than in a payment provider: the platform
-- charges outside the product today, and an unpaid month that nobody can see
-- is the same as an unpaid month that nobody chases.
CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Calendar month being billed, as YYYY-MM.
  period TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'IDR',
  status TEXT NOT NULL DEFAULT 'draft',
  note TEXT,
  due_at INTEGER,
  paid_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- One invoice per tenant per month; a repeat run updates instead of duplicating.
CREATE UNIQUE INDEX idx_invoice_period ON invoices(tenant_id, period);
CREATE INDEX idx_invoice_status ON invoices(status, due_at);
