-- Per-tenant model provider, and what the bot is for.

-- Which vendor to call. Empty means follow the platform default, which is how
-- every existing tenant keeps working without being touched.
ALTER TABLE tenants ADD COLUMN llm_provider TEXT;

-- Only set for a custom endpoint; the known providers carry their own URL.
ALTER TABLE tenants ADD COLUMN llm_base_url TEXT;

-- AES-GCM ciphertext of the tenant's own model API key, encrypted with the
-- same platform key as their WhatsApp token. A client bringing their own key
-- pays their own inference bill.
ALTER TABLE tenants ADD COLUMN llm_key_enc TEXT;

-- 'penjualan' or 'layanan'. Changes the playbook the bot follows: qualify and
-- move toward a next step, or answer and close the question out.
ALTER TABLE tenants ADD COLUMN objective TEXT NOT NULL DEFAULT 'penjualan';
