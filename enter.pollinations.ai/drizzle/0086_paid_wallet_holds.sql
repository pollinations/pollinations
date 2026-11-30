CREATE TABLE paid_wallet_hold (
    request_id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    amount REAL NOT NULL CHECK (amount > 0),
    -- NULL means this execution still owns its hold. Zero releases it.
    charged REAL CHECK (charged >= 0),
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX paid_wallet_hold_active ON paid_wallet_hold(user_id) WHERE charged IS NULL;
