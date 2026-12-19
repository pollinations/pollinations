-- A GitHub handle names one account: community model ids use it. Before the
-- unique index, clear the handle on all but the most recently updated
-- account holding it; the next GitHub sign-in sets the current handle again.
UPDATE user SET github_username = NULL
WHERE id IN (
    SELECT id FROM (
        SELECT id, row_number() OVER (
            PARTITION BY lower(github_username)
            ORDER BY updated_at DESC, id DESC
        ) AS position
        FROM user
        WHERE github_username IS NOT NULL
    )
    WHERE position > 1
);
CREATE UNIQUE INDEX IF NOT EXISTS user_github_username_unique
    ON user (lower(github_username))
    WHERE github_username IS NOT NULL;
