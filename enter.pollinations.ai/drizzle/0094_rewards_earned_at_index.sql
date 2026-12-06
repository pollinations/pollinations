-- The column default writes milliseconds (Drizzle's defaultNow), while Enter
-- writes seconds. 16 rewards inserted by hand got the default. Store them in
-- seconds, and convert any future insert that relies on the default, so
-- earned_at order is true and the monthly race stops counting them as earned
-- this month. A trigger avoids rebuilding the 190k-row table to change the
-- default.
UPDATE rewards SET earned_at = earned_at / 1000 WHERE earned_at > 10000000000;
CREATE TRIGGER rewards_earned_at_seconds AFTER INSERT ON rewards
WHEN NEW.earned_at > 10000000000
BEGIN
    UPDATE rewards SET earned_at = NEW.earned_at / 1000 WHERE id = NEW.id;
END;
-- The quest boards copy rewards to Tinybird in earned_at order, reading only
-- rewards earned since the last copy instead of the whole table.
CREATE INDEX idx_rewards_earned_at ON rewards(earned_at, id);
