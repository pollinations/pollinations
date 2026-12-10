-- Account deletion cascades away the account's upload rows, which are the only
-- record of their files. The trigger saves their IDs in the same transaction,
-- whichever path deletes the account; Media's cron then deletes the files.
CREATE TABLE media_deleted_upload (id TEXT PRIMARY KEY NOT NULL);
CREATE TRIGGER media_deleted_upload_on_user_delete BEFORE DELETE ON user
BEGIN
    INSERT OR IGNORE INTO media_deleted_upload (id)
    SELECT id FROM media_item WHERE owner_user_id = OLD.id;
END;
