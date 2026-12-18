-- An account merged into another keeps its row for audit, pointing to it.
ALTER TABLE user ADD COLUMN merged_into_user_id TEXT;
ALTER TABLE user ADD COLUMN merged_at INTEGER;
