// MCP servers a user saved on their account. Gen forwards
// /mcp/my/<name> to the saved URL for the owner's keys and agents only.

import {
    integer,
    primaryKey,
    sqliteTable,
    text,
} from "drizzle-orm/sqlite-core";
import { user } from "./better-auth.ts";

export const myMcpServer = sqliteTable(
    "my_mcp_server",
    {
        userId: text("user_id")
            .notNull()
            .references(() => user.id, { onDelete: "cascade" }),
        name: text("name").notNull(),
        url: text("url").notNull(),
        // One fixed request header, such as Authorization. The value is
        // encrypted like a community model's bearer token and never returned.
        headerName: text("header_name"),
        headerValueCiphertext: text("header_value_ciphertext"),
        createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    },
    (table) => [primaryKey({ columns: [table.userId, table.name] })],
);
