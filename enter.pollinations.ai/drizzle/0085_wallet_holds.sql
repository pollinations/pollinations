-- Funds set aside for one billable provider attempt before it starts.
-- An open hold (charged IS NULL) is unavailable to every other request on the
-- account, across all keys. Settling records the actual charge; a confirmed
-- zero-cost refusal records 0. An attempt whose outcome is unknown stays open.
CREATE TABLE wallet_hold (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    bucket TEXT NOT NULL CHECK (bucket IN ('tier', 'pack')),
    amount REAL NOT NULL CHECK (amount > 0),
    charged REAL CHECK (charged >= 0),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    resolved_at INTEGER
);
CREATE INDEX wallet_hold_open ON wallet_hold(user_id, bucket) WHERE charged IS NULL;
