ALTER TABLE media_item ADD COLUMN stored_at TEXT;
CREATE TABLE media_extension (
    owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    app_id TEXT NOT NULL,
    id TEXT NOT NULL,
    stored_at TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (owner_user_id, app_id, id)
);
CREATE INDEX idx_media_extension_expiry ON media_extension(expires_at);
