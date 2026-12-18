-- An app-issued key lists only that app's uploads. Without the app in the
-- index, a list that matches nothing reads every row the account owns.
CREATE INDEX idx_media_item_owner_app_created ON media_item(owner_user_id, app_key_id, created_at);
