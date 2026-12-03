-- A hold whose settle or release failed (for example during a D1 overload)
-- stops counting after an hour but stays in the table. Indexed only by
-- (user_id, bucket), every new hold read all of the user's leftover rows,
-- about 2,000 per hold by December 3. Indexing the time lets a new hold read
-- only the user's last hour.
DROP INDEX wallet_hold_user;
CREATE INDEX wallet_hold_user_created ON wallet_hold(user_id, created_at);

-- Remove leftovers once. A day is far past any running request, whose hold
-- must still exist to be charged.
DELETE FROM wallet_hold WHERE created_at < unixepoch() - 86400;
