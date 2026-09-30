-- A third way to reach WhatsApp: Fonnte, an Indonesian gateway.
--
-- WAHA and the bridge both need somewhere to run; Fonnte keeps the WhatsApp
-- session on its own servers, so the Worker only makes an HTTP call, exactly
-- as it does for Meta. That makes it the one unofficial route that needs no
-- machine of ours at all, which is why it is the fastest to put in a client's
-- hands. Encrypted with the platform key, like every other stored secret.
ALTER TABLE tenants ADD COLUMN fonnte_token_enc TEXT;
