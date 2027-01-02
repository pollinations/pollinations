// Run with a staging read TB_TOKEN. All four sources are inline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("a rolling signup burst and shared generation IPs match independently", async () => {
    const pipe = readFileSync(
        new URL(
            "../endpoints/infra_watch_quest_observations.pipe",
            import.meta.url,
        ),
        "utf8",
    );
    const [signups, matches, report] = [
        ...pipe.matchAll(/SQL >\n {4}%\n([\s\S]*?)\n(?:NODE|TYPE)/g),
    ].map((m) => m[1]);
    // Five at the exact boundary across midnight, one duplicate, and an
    // overlapping sixth. A second domain takes one second too long.
    const users = `(SELECT e.1 AS user_id, e.2 AS email_domain, toDateTime64(86400 + e.3,3) AS timestamp,
        'production' AS environment, 'signup_completed' AS event
        FROM (SELECT arrayJoin([
        ('a','a.test',-120),('b','a.test',-60),('b','a.test',-60),('c','a.test',60),
        ('d','a.test',120),('e','a.test',180),('f','a.test',181),
        ('g','b.test',0),('h','b.test',60),('i','b.test',120),('j','b.test',180),('k','b.test',301),
        ('l','c.test',10),('m','',80)]) AS e))`;
    const events = `(SELECT e.1 AS user_id, e.2 AS ip_hash, '' AS ip_subnet,
        toDateTime(87000) AS start_time, 'production' AS environment, 1 AS is_final, 'text' AS event_type
        FROM (SELECT arrayJoin([('a','ip'),('g','ip'),('g','ip'),('h','local'),('i','local'),
        ('j',''),('l',''),('l','public'),('m','public')]) AS e))`;
    const query = report
        .replace("quest_matches", `(${matches})`)
        .replaceAll("quest_signups", `(${signups})`)
        .replaceAll("product_event", users)
        .replace("generation_event_v2", events)
        .replace(
            "quest_reward FINAL",
            `(SELECT 'a' AS user_id,'first_api_key' AS quest_id,
            'production' AS environment,toDateTime(86295) AS claimed_at)`,
        )
        .replace(
            "current_d1_user",
            "(SELECT 'g' AS id,1 AS quest_pollen_restricted)",
        )
        .replaceAll("{{UInt32(day_start, required=True)}}", "86400");
    const response = await fetch(
        "https://api.europe-west2.gcp.tinybird.co/v0/sql",
        {
            method: "POST",
            headers: { Authorization: `Bearer ${process.env.TB_TOKEN}` },
            body: new URLSearchParams({ q: `${query} FORMAT JSON` }),
        },
    );
    const { data, error } = await response.json();
    assert.equal(response.status, 200, error);
    assert.deepEqual(data, [
        {
            domain: "a.test",
            burst: 6,
            shared: 1,
            accounts: 6,
            fast_keys: 1,
            held: 0,
            known: 0,
        },
        {
            domain: "b.test",
            burst: 0,
            shared: 1,
            accounts: 1,
            fast_keys: 0,
            held: 1,
            known: 1,
        },
    ]);
});
