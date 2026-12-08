-- Upload file names, so owners can search their library. NULL marks a row the
-- media worker has not backfilled from R2 yet; "" means the upload had no name.
ALTER TABLE media_item ADD COLUMN name TEXT;
CREATE INDEX idx_media_item_name_pending ON media_item(id) WHERE name IS NULL;
