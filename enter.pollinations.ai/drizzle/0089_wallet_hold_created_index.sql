-- A hold whose settle or release failed (for example during a D1 overload)
-- stops counting after an hour but stays in the table. Indexed only by
-- (user_id, bucket), every new hold read all of the user's leftover rows,
-- about 2,000 per hold by December 3. Indexing the time lets a new hold read
-- only the user's last hour. Create before dropping, so holds always have a
-- user_id index.
CREATE INDEX wallet_hold_user_created ON wallet_hold(user_id, created_at);
DROP INDEX wallet_hold_user;
