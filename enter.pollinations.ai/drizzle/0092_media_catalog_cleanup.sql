-- Only unpublished rows need lifecycle cleanup. Published gallery entries reserve
-- their IDs even after the blob expires.
ALTER TABLE media_item ADD COLUMN check_after INTEGER;
UPDATE media_item SET check_after = created_at + 2592000
WHERE NOT EXISTS (SELECT 1 FROM media_tag WHERE item_id = media_item.id);
CREATE INDEX idx_media_item_check_after ON media_item(check_after)
WHERE check_after IS NOT NULL;
