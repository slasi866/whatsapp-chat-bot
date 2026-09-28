-- Pesat Advisor: a five-question consultative interview over WhatsApp.

-- Which engine answers a tenant's customers. Every existing tenant keeps the
-- document-grounded bot; only a tenant switched explicitly runs the advisor.
ALTER TABLE tenants ADD COLUMN bot_mode TEXT NOT NULL DEFAULT 'knowledge';

-- One row per interview. Kept in D1 rather than KV because the web handoff
-- reads it by session id straight after the last reply, and KV is only
-- eventually consistent.
CREATE TABLE advisor_sessions (
  id              TEXT PRIMARY KEY,           -- UUID, also the ?sid= of the magic link
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_wa_id   TEXT NOT NULL,
  contact_name    TEXT,
  status          TEXT NOT NULL DEFAULT 'active',  -- active | completed
  question_count  INTEGER NOT NULL DEFAULT 0,       -- questions the bot has asked, 0-5
  history         TEXT NOT NULL DEFAULT '[]',      -- [{role, content}] without tags
  last_choices    TEXT NOT NULL DEFAULT '[]',      -- full text of the options last offered
  brand           TEXT,
  research        TEXT,                            -- Tavily summary, fetched once
  summary         TEXT,                            -- final diagnosis shown at turn 5
  -- The reply being delivered, so a retried queue job resumes instead of
  -- generating (and paying for) a second answer or sending twice.
  pending_job_id  TEXT,
  pending_output  TEXT,
  last_job_id     TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  completed_at    INTEGER
);
CREATE INDEX idx_advisor_contact ON advisor_sessions(tenant_id, contact_wa_id, status, updated_at);
