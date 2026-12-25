-- MCP servers a user saved on their account, reached through Gen at
-- /mcp/my/<name>. The primary key also serves account-deletion cascades.
CREATE TABLE my_mcp_server (
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    header_name TEXT,
    header_value_ciphertext TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, name)
);
