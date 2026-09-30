-- A second way to reach WhatsApp, for numbers that cannot use the Cloud API.
--
-- The official route needs a Meta app, a verified business and an approval
-- that can stall for weeks or, as here, lock behind an account review. WAHA
-- speaks to WhatsApp the way WhatsApp Web does: the client scans a QR code
-- once and the number keeps working. It is unofficial, so it stays a choice
-- per tenant rather than a replacement, and every existing tenant keeps the
-- Cloud API it already uses.
ALTER TABLE tenants ADD COLUMN channel TEXT NOT NULL DEFAULT 'cloud';

-- Where that tenant's WAHA server lives, which session name it runs under,
-- and the key that authenticates us to it. The key is encrypted with the same
-- platform key as the WhatsApp token beside it.
ALTER TABLE tenants ADD COLUMN waha_base_url TEXT;
ALTER TABLE tenants ADD COLUMN waha_session TEXT;
ALTER TABLE tenants ADD COLUMN waha_key_enc TEXT;

-- Inbound WAHA events carry no signature, so each tenant gets an unguessable
-- path token instead: /webhook/waha/<token>.
ALTER TABLE tenants ADD COLUMN waha_hook_token TEXT;
CREATE UNIQUE INDEX idx_tenant_waha_hook ON tenants(waha_hook_token) WHERE waha_hook_token IS NOT NULL;
