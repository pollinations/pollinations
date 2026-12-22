import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import migrationSql from "../drizzle/0112_publish_permission.sql?raw";

it("adds publish to keys that have keys or machines, once", async () => {
    await env.DB.prepare(
        "CREATE TABLE publish_permission_apikey (id TEXT PRIMARY KEY, permissions TEXT)",
    ).run();
    const rows = {
        machines: '{"models":["text"],"account":["usage","machines"]}',
        keys: '{"account":["keys"]}',
        keysAndMachines: '{"account":["keys","machines"]}',
        done: '{"account":["machines","publish"]}',
        usage: '{"account":["usage"]}',
        model: '{"models":["machines"],"account":["usage"]}',
        noAccount: '{"models":["machines"]}',
        invalid: '{"account":["machines"]',
        none: null,
    };
    await env.DB.batch(
        Object.entries(rows).map(([id, permissions]) =>
            env.DB.prepare(
                "INSERT INTO publish_permission_apikey VALUES (?, ?)",
            ).bind(id, permissions),
        ),
    );

    const statement = migrationSql.replace(
        /\bapikey\b/g,
        "publish_permission_apikey",
    );
    await env.DB.prepare(statement).run();
    await env.DB.prepare(statement).run();

    const { results } = await env.DB.prepare(
        "SELECT id, permissions FROM publish_permission_apikey",
    ).all<{ id: string; permissions: string | null }>();
    expect(
        Object.fromEntries(results.map((row) => [row.id, row.permissions])),
    ).toEqual({
        ...rows,
        machines:
            '{"models":["text"],"account":["usage","machines","publish"]}',
        keys: '{"account":["keys","publish"]}',
        keysAndMachines: '{"account":["keys","machines","publish"]}',
    });
});
