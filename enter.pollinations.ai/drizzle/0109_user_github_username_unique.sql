-- A GitHub handle names one account: community model ids use it. Nothing in
-- the table proves which holder of a duplicated handle owns it on GitHub, so
-- clear it on all of them. The scheduled GitHub username sync and the next
-- GitHub sign-in set it again from the immutable GitHub id.
UPDATE user SET github_username = NULL
WHERE lower(github_username) IN (
    SELECT lower(github_username) FROM user
    WHERE github_username IS NOT NULL
    GROUP BY lower(github_username)
    HAVING count(*) > 1
);
-- NULLs stay distinct in a unique index, so accounts without GitHub coexist.
CREATE UNIQUE INDEX IF NOT EXISTS user_github_username_unique
    ON user (lower(github_username));
