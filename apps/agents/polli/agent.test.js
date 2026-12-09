import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const agent = JSON.parse(
    readFileSync(new URL("agent.json", import.meta.url), "utf8"),
);

test("system prompt stays under 8000 characters", () => {
    assert.ok(
        agent.systemPrompt.length < 8000,
        String(agent.systemPrompt.length),
    );
});

test("every server the prompt relies on is attached", () => {
    for (const server of ["repo", "exa", "visuals", "scrape", "github"])
        assert.ok(agent.mcpServers.includes(server), server);
});
