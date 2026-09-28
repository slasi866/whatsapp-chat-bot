-- A tenant whose number lives in its own Meta app, rather than the platform's.
--
-- Webhook signatures are made with the App Secret of the app that owns the
-- number, so a single platform secret silently rejects every such tenant: the
-- messages arrive and are dropped, which looks exactly like a webhook that was
-- never configured. Storing the secret per tenant makes that case testable.
-- Encrypted with the same platform key as the WhatsApp token beside it.
ALTER TABLE tenants ADD COLUMN wa_app_secret_enc TEXT;
