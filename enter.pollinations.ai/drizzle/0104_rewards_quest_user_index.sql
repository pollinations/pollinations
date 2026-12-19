-- Count promo redemptions by quest. Include user_id so auto-claims
-- can still find one user's rewards without reading the whole quest.
CREATE INDEX IF NOT EXISTS idx_rewards_quest_user ON rewards (quest_id, user_id);
