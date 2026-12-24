const assert = require("node:assert/strict");
const test = require("node:test");

test("isolated Gen binds private MCP Workers without legacy routes or origins", async () => {
    const { isolatedConfig, mcpIds, stagingMcp } = await import(
        "./staging-workers.mjs"
    );
    const workers = mcpIds.map(stagingMcp);
    const bindings = new Set();
    for (const { config, service } of workers) {
        assert.equal(service.service, config.name);
        assert.ok(service.binding && !bindings.has(service.binding));
        bindings.add(service.binding);
        const target = isolatedConfig(config);
        assert.equal(target.account_id, "0f99c64825895fe4f322c34c6c9ca0a8");
        assert.equal(target.workers_dev, false);
        assert.equal(target.preview_urls, false);
        assert.deepEqual(target.routes ?? [], []);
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
    const { stagingMcp, mcpTag } = await import("./staging-workers.mjs");
    const worker = stagingMcp("pollinations");
    const tag = mcpTag(worker);
    assert.equal(mcpTag(stagingMcp("pollinations")), tag);
    worker.config.vars.POLLINATIONS_BASE_URL = "https://example.org";
    assert.notEqual(mcpTag(worker), tag);
});

test("the staging router owns only .dev and serves the isolated website", async () => {
    const { experimental_readRawConfig } = await import("wrangler");
    const { account } = await import("./staging-workers.mjs");
    const { rawConfig } = experimental_readRawConfig({
        config: require("node:path").resolve(
            __dirname,
            "../staging/wrangler.toml",
        ),
    });
    assert.equal(rawConfig.account_id, account);
    assert.deepEqual(rawConfig.routes.map(({ pattern }) => pattern).sort(), [
        "media.pollinations.dev",
        "pollinations.dev",
    ]);
    assert.equal(rawConfig.services.length, 1);
    assert.equal(rawConfig.services[0].binding, "WEBSITE");
    assert.equal(rawConfig.services[0].service, "website");
});

test("a targeted staging publish stops before building or applying migrations", () => {
    const { spawnSync } = require("node:child_process");
    const { resolve } = require("node:path");
    const result = spawnSync(
        process.execPath,
        [
            resolve(__dirname, "deploy-isolated-staging.mjs"),
            "--service",
            "enter",
            "--publish",
        ],
        { encoding: "utf8", env: { GITHUB_ACTIONS: "true" } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Publish all staging services together/);
});

test("dev and staging SOPS files omit Enter admin and deployment tokens", () => {
    for (const service of ["enter", "gen"]) {
        for (const env of ["dev", "staging"]) {
            const path = `../../../${service}.pollinations.ai/secrets/${env}.vars.json`;
            const secrets = require(path);
            for (const key of [
                "PLN_ENTER_TOKEN",
                "CODE_AGENT_DEPLOY_API_TOKEN",
            ]) {
                assert.ok(!(key in secrets), `${path} contains ${key}`);
            }
        }
    }
});
