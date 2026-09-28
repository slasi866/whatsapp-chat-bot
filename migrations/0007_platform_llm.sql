-- Platform-wide settings, so the model provider and its API key can be set
-- from the console instead of only through `wrangler secret put`.
-- Values are opaque strings; secrets are stored already encrypted.
CREATE TABLE platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at INTEGER NOT NULL
);
