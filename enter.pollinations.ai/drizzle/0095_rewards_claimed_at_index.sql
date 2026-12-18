-- The quest boards count claimed rewards, and Enter's cron copies each reward
-- to Tinybird when it is claimed, in (claimed_at, id) order. Without this
-- index every run would scan the whole rewards table.
CREATE INDEX IF NOT EXISTS idx_rewards_claimed_at ON rewards (claimed_at, id);
