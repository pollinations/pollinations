-- All model and agent types share the same 100-listing catalog quota.
-- A skipped INSERT returns no row; the create handlers report the limit.
CREATE TRIGGER community_endpoint_quota BEFORE INSERT ON community_endpoint
WHEN EXISTS (
    SELECT 1 FROM community_endpoint WHERE owner_user_id = NEW.owner_user_id LIMIT 1 OFFSET 99
)
BEGIN
    SELECT RAISE(IGNORE);
END;
