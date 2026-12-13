const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { discover, selectChanged } = require("./discover.cjs");

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-discovery-"));
    fs.mkdirSync(path.join(root, "bots", "telegram", "mama-barbara"), {
        recursive: true,
    });
    fs.mkdirSync(path.join(root, "bots", "plain"), { recursive: true });
    fs.mkdirSync(path.join(root, "mcp", "exa"), { recursive: true });
    fs.mkdirSync(path.join(root, "operations", "kpi"), { recursive: true });
    fs.mkdirSync(path.join(root, "operations", "dashboards", "economics"), {
        recursive: true,
    });
    fs.mkdirSync(path.join(root, "operations", "infrastructure", "gpu"), {
        recursive: true,
    });
    fs.writeFileSync(
        path.join(root, "mcp", "exa", "deploy.json"),
        JSON.stringify({ target: "worker", credentials: "myceli" }),
    );
    fs.writeFileSync(
        path.join(root, "bots", "telegram", "mama-barbara", "deploy.json"),
        JSON.stringify({
            target: "worker",
            credentials: "apps",
            watch: ["packages/ui/"],
        }),
    );
    fs.writeFileSync(
        path.join(root, "operations", "kpi", "deploy.json"),
        JSON.stringify({ target: "worker", credentials: "myceli" }),
    );
    fs.writeFileSync(
        path.join(root, "operations", "dashboards", "economics", "deploy.json"),
        JSON.stringify({ target: "script", credentials: "myceli" }),
    );
    return root;
}

test("discovers only directories with valid manifests", () => {
    const root = fixture();
    assert.deepEqual(
        discover("mcp", root).map((app) => app.path),
        ["mcp/exa"],
    );
    assert.deepEqual(
        discover("operations", root).map((app) => app.path),
        ["operations/dashboards/economics", "operations/kpi"],
    );
    assert.deepEqual(
        discover("all", root).map((app) => [app.path, app.name]),
        [
            ["bots/telegram/mama-barbara", "mama-barbara"],
            ["mcp/exa", "exa-mcp"],
            ["operations/dashboards/economics", "economics"],
            ["operations/kpi", "kpi"],
        ],
    );
    fs.rmSync(root, { recursive: true, force: true });
});

test("selects direct and shared dependency changes", () => {
    const root = fixture();
    const apps = discover("all", root);
    assert.deepEqual(
        selectChanged(apps, ["bots/telegram/mama-barbara/mama.ts"]).map(
            (app) => app.deploymentId,
        ),
        ["apps/mama-barbara"],
    );
    assert.deepEqual(
        selectChanged(apps, ["mcp/exa/worker.js"]).map((app) => app.path),
        ["mcp/exa"],
    );
    assert.equal(selectChanged(apps, ["packages/ui/src/index.ts"]).length, 1);
    assert.equal(selectChanged(apps, ["README.md"]).length, 0);
    assert.equal(
        selectChanged(apps, ["operations/infrastructure/deployment/deploy.sh"])
            .length,
        0,
    );
    fs.rmSync(root, { recursive: true, force: true });
});

test("selects visuals and machines when the shared MCP request parser changes", () => {
    const apps = discover("mcp");
    const selected = new Set(
        selectChanged(apps, ["shared/mcp-request.ts"]).map((app) => app.path),
    );
    assert.ok(selected.has("mcp/machines"));
    assert.ok(selected.has("mcp/visuals"));
});

test("keeps the deployment IDs of grouped MCP servers", () => {
    const root = fixture();
    try {
        for (const name of ["pollinations", "repo"]) {
            const dir = path.join(root, "mcp", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
                path.join(dir, "deploy.json"),
                JSON.stringify({ target: "worker" }),
            );
        }
        const apps = discover("mcp", root);
        assert.deepEqual(
            selectChanged(apps, [
                "mcp/pollinations/worker.js",
                "mcp/repo/worker.js",
            ]).map(({ path, name, deploymentId }) => [
                path,
                name,
                deploymentId,
            ]),
            [
                ["mcp/pollinations", "mcp", "apps/mcp"],
                ["mcp/repo", "repo-mcp", "apps/repo-mcp"],
            ],
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
