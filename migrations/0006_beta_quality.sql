-- Enforce one lead per conversation even when tool calls arrive concurrently.
-- Existing duplicates are consolidated into the oldest row before the unique index is created.
UPDATE leads SET
  name = COALESCE(NULLIF(name, ''), (SELECT NULLIF(other.name, '') FROM leads other
    WHERE other.tenant_id = leads.tenant_id AND other.conversation_id = leads.conversation_id
    ORDER BY other.updated_at DESC, other.created_at DESC LIMIT 1)),
  email = COALESCE(NULLIF(email, ''), (SELECT NULLIF(other.email, '') FROM leads other
    WHERE other.tenant_id = leads.tenant_id AND other.conversation_id = leads.conversation_id
    ORDER BY other.updated_at DESC, other.created_at DESC LIMIT 1)),
  interest = COALESCE(NULLIF(interest, ''), (SELECT NULLIF(other.interest, '') FROM leads other
    WHERE other.tenant_id = leads.tenant_id AND other.conversation_id = leads.conversation_id
    ORDER BY other.updated_at DESC, other.created_at DESC LIMIT 1)),
  notes = COALESCE(NULLIF(notes, ''), (SELECT NULLIF(other.notes, '') FROM leads other
    WHERE other.tenant_id = leads.tenant_id AND other.conversation_id = leads.conversation_id
    ORDER BY other.updated_at DESC, other.created_at DESC LIMIT 1))
WHERE rowid IN (SELECT MIN(rowid) FROM leads GROUP BY tenant_id, conversation_id);

DELETE FROM leads WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM leads GROUP BY tenant_id, conversation_id
);

CREATE UNIQUE INDEX idx_lead_conversation_unique ON leads(tenant_id, conversation_id);
