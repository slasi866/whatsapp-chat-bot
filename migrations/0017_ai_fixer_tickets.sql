-- 0017_ai_fixer_tickets.sql
-- JDP AI Fixer Skill: platform_admins, tickets, ticket_messages, ticket_attachments,
-- ticket_emails, and safe in-app assistant chat tables (SQLite / Cloudflare D1).

CREATE TABLE IF NOT EXISTS platform_admins (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  nama TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  reporter_user_id TEXT NOT NULL,
  reporter_nama TEXT,
  reporter_email TEXT,
  reporter_role TEXT,
  type TEXT NOT NULL CHECK(type IN ('bug','feature')),
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL,
  page_url TEXT,
  status TEXT NOT NULL,
  priority TEXT DEFAULT 'normal',
  approved_by TEXT,
  approved_at TEXT,
  approval_note TEXT,
  fix_attempts INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  commit_sha TEXT,
  last_fix_summary TEXT,
  last_error TEXT,
  verified_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  author_type TEXT NOT NULL CHECK(author_type IN ('reporter','admin','system')),
  author_id TEXT,
  author_nama TEXT,
  body TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ticket_attachments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  message_id TEXT,
  file_name TEXT,
  mime TEXT,
  size INTEGER,
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS ticket_emails (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  ticket_id TEXT,
  direction TEXT NOT NULL CHECK(direction IN ('out','in')),
  to_email TEXT,
  from_email TEXT,
  subject TEXT,
  body TEXT,
  resend_id TEXT,
  message_id TEXT,
  status TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT,
  closed_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT,
  meta TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_pending_actions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS chat_audit (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT,
  ok INTEGER,
  result TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_tickets_org ON tickets(org_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id);
CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket ON ticket_attachments(ticket_id);
CREATE INDEX IF NOT EXISTS idx_ticket_emails_ticket ON ticket_emails(ticket_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_emails_message_id
  ON ticket_emails(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_open ON chat_sessions(org_id, user_id, closed_at);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_org_created ON chat_messages(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_pending_user_status ON chat_pending_actions(org_id, user_id, status);
CREATE INDEX IF NOT EXISTS idx_chat_audit_org_created ON chat_audit(org_id, created_at);

INSERT INTO platform_admins (id, email, nama, status, created_at)
VALUES ('pa-nell', 'n311311@gmail.com', 'Nell VH', 'active', datetime('now'))
ON CONFLICT(email) DO NOTHING;
