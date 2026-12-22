const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { discover, selectChanged } = require("./discover.cjs");

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-discovery-"));
    fs.mkdirSync(path.join(root, "apps", "chat"), { recursive: true });
    fs.mkdirSync(path.join(root, "apps", "plain"), { recursive: true });
    fs.mkdirSync(path.join(root, "apps", "mcp", "exa"), { recursive: true });
    fs.mkdirSync(path.join(root, "operations", "kpi"), { recursive: true });
    fs.mkdirSync(path.join(root, "operations", "dashboards", "economics"), {
        recursive: true,
    });
    fs.mkdirSync(path.join(root, "operations", "infrastructure", "gpu"), {
        recursive: true,
    });
    fs.writeFileSync(
        path.join(root, "apps", "mcp", "exa", "deploy.json"),
        JSON.stringify({ target: "worker", credentials: "workers" }),
    );
    fs.writeFileSync(
        path.join(root, "apps", "chat", "deploy.json"),
        JSON.stringify({
            target: "script",
            credentials: "pages",
            watch: ["packages/ui/"],
        }),
    );
    fs.writeFileSync(
        path.join(root, "operations", "kpi", "deploy.json"),
        JSON.stringify({ target: "worker", credentials: "workers" }),
    );
    fs.writeFileSync(
        path.join(root, "operations", "dashboards", "economics", "deploy.json"),
        JSON.stringify({ target: "script", credentials: "workers" }),
    );
    return root;
}

test("discovers only directories with valid manifests", () => {
    const root = fixture();
    assert.deepEqual(
        discover("apps", root).map((app) => app.path),
        ["apps/chat", "apps/mcp/exa"],
    );
    assert.deepEqual(
        discover("operations", root).map((app) => app.path),
        ["operations/dashboards/economics", "operations/kpi"],
    );
    assert.deepEqual(
        discover("all", root).map((app) => [
            app.path,
            app.name,
            app.credentials,
        ]),
        [
            ["apps/chat", "chat", "pages"],
            ["apps/mcp/exa", "exa-mcp", "workers"],
            ["operations/dashboards/economics", "economics", "workers"],
            ["operations/kpi", "kpi", "workers"],
        ],
    );
    fs.rmSync(root, { recursive: true, force: true });
});

test("selects direct and shared dependency changes", () => {
    const root = fixture();
    const apps = discover("apps", root);
    assert.equal(selectChanged(apps, ["apps/chat/src/App.tsx"]).length, 1);
    assert.deepEqual(
        selectChanged(apps, ["apps/mcp/exa/worker.js"]).map((app) => app.path),
        ["apps/mcp/exa"],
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
    const apps = discover("apps");
    const selected = new Set(
        selectChanged(apps, ["shared/mcp-request.ts"]).map((app) => app.path),
    );
    assert.ok(selected.has("apps/mcp/machines"));
    assert.ok(selected.has("apps/mcp/visuals"));
});

test("keeps the deployment IDs of grouped MCP servers", () => {
    const root = fixture();
    try {
        for (const name of ["pollinations", "repo"]) {
            const dir = path.join(root, "apps", "mcp", name);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(
                path.join(dir, "deploy.json"),
                JSON.stringify({ target: "worker" }),
            );
        }
        const apps = discover("apps", root);
        assert.equal(
            apps.find((app) => app.name === "mcp").credentials,
            "none",
        );
        assert.deepEqual(
            selectChanged(apps, [
                "apps/mcp/pollinations/worker.js",
                "apps/mcp/repo/worker.js",
            ]).map(({ path, name, deploymentId }) => [
                path,
                name,
                deploymentId,
            ]),
            [
                ["apps/mcp/pollinations", "mcp", "apps/mcp"],
                ["apps/mcp/repo", "repo-mcp", "apps/repo-mcp"],
            ],
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
