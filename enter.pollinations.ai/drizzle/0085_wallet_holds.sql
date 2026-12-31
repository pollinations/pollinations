-- Funds set aside for one billable provider attempt while it runs. A hold is
-- unavailable to every other request on the account, across all keys. The row
-- is deleted when the attempt is charged or gives its money back, so the table
-- only contains requests in flight.
CREATE TABLE wallet_hold (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    bucket TEXT NOT NULL CHECK (bucket IN ('tier', 'pack')),
    amount REAL NOT NULL CHECK (amount > 0),
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX wallet_hold_user ON wallet_hold(user_id, bucket);
