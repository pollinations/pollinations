// Run with a staging read TB_TOKEN. The query reads inline events only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { signInFailing } from "../../../operations/monitoring/infra-watch/src/rules.js";

async function funnel(rows) {
    assert.ok(process.env.TB_TOKEN);
    const pipe = readFileSync(
        new URL("../endpoints/infra_watch_sign_in.pipe", import.meta.url),
        "utf8",
    );
    const [attempts, totals] = [
        ...pipe.matchAll(/SQL >\n([\s\S]*?)\n(?:NODE|TYPE)/g),
    ].map((m) => m[1]);
    const events = `(SELECT e.1 AS provider, e.2 AS event, e.3 AS flow_id,
        e.4 AS reason, now() AS timestamp, 'production' AS environment
        FROM (SELECT arrayJoin([${rows.join(",")}]) AS e))`;
    const query = totals.replace(
        "FROM attempts",
        `FROM (${attempts.replace("FROM product_event", `FROM ${events}`)})`,
    );
    const response = await fetch(
        "https://api.europe-west2.gcp.tinybird.co/v0/sql",
        {
            method: "POST",
            headers: { Authorization: `Bearer ${process.env.TB_TOKEN}` },
            body: new URLSearchParams({
                q: `${query} ORDER BY provider FORMAT JSON`,
            }),
        },
    );
    const { data, error } = await response.json();
    assert.equal(response.status, 200, error);
    return data;
}

function callback(provider, flow, failure) {
    const rows = [`('${provider}','sign_in_returned','${flow}','')`];
    if (failure)
        rows.push(`('${provider}','sign_in_failed','${flow}','${failure}')`);
    return rows;
}

test("a replay burst stays quiet while distinct server errors and interrupted returns page", async () => {
    // Reproduce the 20 Dec counts assuming the 19 retries share a used state.
    const rows = [];
    for (let i = 0; i < 11; i++) {
        rows.push(
            ...callback("github", i),
            "('github','sign_in_completed','','')",
        );
    }
    for (let i = 0; i < 19; i++) {
        rows.push(...callback("github", 0, i < 11 ? "state_mismatch" : null));
    }
    // A later rejection must not hide an error or missing outcome.
    for (let i = 0; i < 10; i++) {
        rows.push(
            ...callback("google", i, i < 5 ? "internal_server_error" : null),
        );
        rows.push(...callback("google", i, "state_mismatch"));
    }
    const data = await funnel(rows);
    assert.deepEqual(data, [
        {
            provider: "github",
            started: 0,
            returned: 11,
            rejected: 0,
            completed: 11,
        },
        {
            provider: "google",
            started: 0,
            returned: 10,
            rejected: 0,
            completed: 0,
        },
    ]);
    assert.deepEqual(
        signInFailing(data).signin.providers.map((p) => p.provider),
        ["google"],
    );
});

test("widespread state failures still page, including callbacks without a tag", async () => {
    const rows = [];
    for (let i = 0; i < 10; i++) {
        rows.push(...callback("github", i, "state_mismatch"));
        rows.push(...callback("github", i, "state_mismatch"));
        rows.push(...callback("google", "", "state_not_found"));
    }
    const data = await funnel(rows);
    assert.deepEqual(
        data.map((p) => [p.returned, p.rejected]),
        [
            [10, 10],
            [10, 10],
        ],
    );
    assert.equal(signInFailing(data).signin.providers.length, 2);
});
