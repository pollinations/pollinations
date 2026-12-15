const assert = require("node:assert/strict");
const test = require("node:test");

test("isolated Gen binds private MCP Workers without legacy routes or origins", async () => {
    const { mcpIds, stagingMcp } = await import("./staging-mcp.mjs");
    const workers = mcpIds.map(stagingMcp);
    const bindings = new Set();
    for (const { config, service } of workers) {
        assert.equal(service.service, config.name);
        assert.ok(service.binding && !bindings.has(service.binding));
        bindings.add(service.binding);
        assert.equal(config.routes, undefined);
        assert.equal(config.account_id, undefined);
        assert.doesNotMatch(JSON.stringify(config), /pollinations\.ai/);
    }
    for (const id of ["pollinations", "pollinations-code"]) {
        assert.equal(
            stagingMcp(id).config.vars.POLLINATIONS_BASE_URL,
            "https://gen.pollinations.dev",
        );
    }
    assert.deepEqual(stagingMcp("visuals").config.services, [
        { binding: "MEDIA", service: "media", entrypoint: "MediaUpload" },
    ]);
});

test("a change in MCP deployment settings invalidates the active tag", async () => {
    const { stagingMcp, mcpTag } = await import("./staging-mcp.mjs");
    const worker = stagingMcp("pollinations");
    const tag = mcpTag(worker);
    assert.equal(mcpTag(stagingMcp("pollinations")), tag);
    worker.config.vars.POLLINATIONS_BASE_URL = "https://example.org";
    assert.notEqual(mcpTag(worker), tag);
});
