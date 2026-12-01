-- A person's key, encrypted (AES-GCM with TOKEN_ENCRYPTION_KEY), so the owner / admin and the person can see it again.
-- NULL for people added before this: filled in the next time they sign in with their key.
ALTER TABLE team_members ADD COLUMN key_enc TEXT;
