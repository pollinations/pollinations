-- The model and MIME type of an extended file, so filters still find it once
-- its 30-day receipt has expired. NULL for files extended before this column.
ALTER TABLE media_extension ADD COLUMN model TEXT;
ALTER TABLE media_extension ADD COLUMN content_type TEXT;
