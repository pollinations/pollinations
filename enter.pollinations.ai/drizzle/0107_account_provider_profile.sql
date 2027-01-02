-- Isolated staging displays the last OAuth profile without retaining provider tokens.
ALTER TABLE account ADD COLUMN provider_profile TEXT;
