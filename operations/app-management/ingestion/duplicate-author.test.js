const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const BODY = `### App Name
Sunflower Studio

### App Description
Creates images with the Pollinations API for collaborative design work.

### App URL
https://example.com/app

### GitHub Repository URL
https://github.com/example/sunflower

### App Category
image

### Platform
web

### App Language
en

### Screenshot
![Image](https://github.com/user-attachments/assets/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0)`;

// The same author resubmitting under the same name with different links.
const RESUBMISSION = BODY.replace(
    "https://example.com/app",
    "https://other.example/app",
).replace(
    "https://github.com/example/sunflower",
    "https://github.com/example/other",
);

// validate-submission.js downloads the screenshot; serve a valid one locally.
function screenshotStub(dir) {
    const stub = path.join(dir, "fetch-stub.js");
    fs.writeFileSync(
        stub,
        `const sharp = require(${JSON.stringify(require.resolve("sharp"))});
globalThis.fetch = async () => new Response(await sharp({ create: { width: 1920, height: 1080, channels: 3, background: "#fff" } }).png().toBuffer());
// Run the fake gh script with node: a PATH shim does not work on Windows.
const childProcess = require("node:child_process");
const execFileSync = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) =>
    file === "gh"
        ? execFileSync(process.execPath, [${JSON.stringify(path.join(dir, "gh"))}, ...args], options)
        : execFileSync(file, args, options);
`,
    );
    return ["--require", stub];
}

test("reports a same-author resubmission under the same name", () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "app-validator-"));
    const pending = [
        {
            number: 2,
            body: RESUBMISSION,
            url: "https://github.com/pollinations/pollinations/issues/2",
            // gh reports the numeric author id, the same field the catalog
            // stores as githubUserId; node_id is a different identifier.
            author: { id: 123, node_id: "U_kgDOExample" },
        },
    ];
    fs.writeFileSync(
        path.join(fakeBin, "gh"),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "issue" && args[1] === "view") process.exit(90);
if (args[0] === "issue" && args[1] === "list") {
    console.log(${JSON.stringify(JSON.stringify(pending))});
} else if (args[0] === "api") {
    console.log('{"id":123,"node_id":"U_kgDOExample"}');
} else {
    process.exit(91);
}
`,
        { mode: 0o755 },
    );

    const result = spawnSync(
        process.execPath,
        [
            ...screenshotStub(fakeBin),
            path.join(__dirname, "validate-submission.js"),
        ],
        {
            encoding: "utf8",
            env: {
                ...process.env,
                ISSUE_NUMBER: "1",
                ISSUE_AUTHOR: "example",
                ISSUE_BODY: BODY,
                ISSUE_CREATED_AT: "2026-07-01T00:00:00Z",
                ISSUE_URL:
                    "https://github.com/pollinations/pollinations/issues/1",
                APPROVED_DATE: "2026-07-02",
            },
        },
    );
    fs.rmSync(fakeBin, { recursive: true, force: true });

    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.errors, [
        "This app appears to duplicate open submission #2: https://github.com/pollinations/pollinations/issues/2",
    ]);
    assert.equal(output.valid, false);
    assert.equal(result.status, 2, result.stderr || result.stdout);
});
