-- Record the API key that created a site so scoped `machines` keys only manage their own sites.
ALTER TABLE site ADD COLUMN api_key_id TEXT REFERENCES apikey(id) ON DELETE SET NULL;
CREATE INDEX site_api_key_id_idx ON site(api_key_id);
