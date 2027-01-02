const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
    buildApp,
    parseSubmission,
    validateSubmission,
} = require("./submission.js");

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
![Image](https://github.com/user-attachments/assets/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0)

### Discord Username
sunflower`;

// validate-submission.js downloads the screenshot; serve a valid one locally.
function screenshotStub(dir) {
    const stub = path.join(dir, "fetch-stub.js");
    fs.writeFileSync(
        stub,
        `const sharp = require(${JSON.stringify(require.resolve("sharp"))});
globalThis.fetch = async () => new Response(await sharp({ create: { width: 1920, height: 1080, channels: 3, background: "#fff" } }).png().toBuffer());
`,
    );
    return ["--require", stub];
}

test("parses and validates the issue form", () => {
    const submission = parseSubmission(BODY);
    assert.equal(submission.name, "Sunflower Studio");
    assert.equal(submission.appUrl, "https://example.com/app");
    assert.equal(submission.category, "image");
    assert.equal(submission.platform, "web");
    assert.equal(
        submission.screenshotUrl,
        "https://github.com/user-attachments/assets/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0",
    );
    assert.deepEqual(validateSubmission(submission), []);
});

test("keeps an empty Quest field empty", () => {
    const body = `${BODY}

### Quest

### Notes for the pre-review
Anything the maintainers should know.`;
    const submission = parseSubmission(body);
    assert.equal(submission.quest, "");
    assert.equal(submission.appUrl, "https://example.com/app");
    assert.deepEqual(validateSubmission(submission), []);
});

test("rejects form headings that are repeated or inside an HTML comment", () => {
    const error = (field) =>
        `The "${field}" heading must appear once and not inside an HTML comment.`;
    for (const [body, field] of [
        [`<!--\n### App URL\nhttps://other.example\n-->\n${BODY}`, "App URL"],
        [`### app url \r\nhttps://other.example\r\n${BODY}`, "App URL"],
        [`${BODY}\n\n### Quest\n\n### Quest\n#15600`, "Quest"],
        [`${BODY}\n\n<!--\n### Quest\n#15600`, "Quest"],
        [
            `${BODY}\n\n<!--\n### Quest\n#15600\n-->\n### Quest<!-- a -->\n`,
            "Quest",
        ],
        [`${BODY}\n\n### Quest\n\n###  Quest\n#15600`, "Quest"],
    ]) {
        assert.deepEqual(validateSubmission(parseSubmission(body)), [
            error(field),
        ]);
    }
    assert.deepEqual(
        validateSubmission(parseSubmission(`${BODY}\n\n<!-- a note -->`)),
        [],
    );
});

test("shows the maintainer the link, repository and quest to approve", () => {
    const script = `import json, sys, types
sys.modules["requests"] = types.ModuleType("requests")
import importlib.util
spec = importlib.util.spec_from_file_location("post_review", sys.argv[1])
post_review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(post_review)
print(post_review.submission_facts(json.loads(sys.argv[2])))`;
    const facts = (body) => {
        const result = spawnSync(
            "python3",
            [
                "-B",
                "-c",
                script,
                path.join(__dirname, "post-review.py"),
                JSON.stringify(parseSubmission(body)),
            ],
            { encoding: "utf8" },
        );
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    };
    assert.equal(
        facts(`${BODY}\n\n### Quest\n#15600`),
        `- App URL: <https://example.com/app>
- Repository: <https://github.com/example/sunflower>
- Quest: #15600 (approving also accepts this quest)`,
    );
    assert.match(facts(BODY), /- Quest: none$/);
});

test("requires a screenshot hosted by GitHub", () => {
    const withScreenshot = (value) =>
        parseSubmission(
            BODY.replace(/### Screenshot\n.*\n/, `### Screenshot\n${value}\n`),
        );
    assert.equal(
        withScreenshot(
            '<img width="1920" alt="app" src="https://github.com/user-attachments/assets/abc-123" />',
        ).screenshotUrl,
        "https://github.com/user-attachments/assets/abc-123",
    );
    for (const value of ["_No response_", "https://imgur.com/app.png"]) {
        assert.deepEqual(validateSubmission(withScreenshot(value)), [
            "Screenshot needs a supported GitHub image URL: upload an image in the Screenshot field or link to a raw.githubusercontent.com repository image.",
        ]);
    }
});

test("accepts raw repository screenshots in issue image formats", () => {
    const url =
        "https://raw.githubusercontent.com/pollinations/MIDIjourney/eb9bc217826dd05ee0a7d4f77f0167272242a58d/docs/images/midi-journey-2-catalog-artwork.png";
    for (const value of [url, `![App](${url})`, `<img src="${url}" />`]) {
        const submission = parseSubmission(
            BODY.replace(/### Screenshot\n.*\n/, `### Screenshot\n${value}\n`),
        );
        assert.equal(submission.screenshotUrl, url);
        assert.deepEqual(validateSubmission(submission), []);
    }
});

test("rejects unsupported screenshot hosts and deceptive GitHub URLs", () => {
    for (const url of [
        "https://example.com/app.png",
        "https://raw.githubusercontent.com.evil.example/a/b/main/app.png",
        "https://raw.githubusercontent.com@evil.example/a/b/main/app.png",
        "https://user@raw.githubusercontent.com/a/b/main/app.png",
        "https://raw.githubusercontent.com:8443/a/b/main/app.png",
        "http://raw.githubusercontent.com/a/b/main/app.png",
        "https://raw.githubusercontent.com/a/b/",
        "https://github.com/a/b/blob/main/app.png",
    ]) {
        const submission = parseSubmission(
            BODY.replace(/### Screenshot\n.*\n/, `### Screenshot\n${url}\n`),
        );
        assert.equal(submission.screenshotUrl, "", url);
        assert.match(
            validateSubmission(submission)[0],
            /supported GitHub image URL/,
        );
    }
});

test("rejects issue-closing phrases in the name and description", () => {
    const description =
        "Creates images with the Pollinations API for collaborative design work.";
    for (const phrase of [
        "Fixes #123",
        "closes: pollinations/pollinations#5",
        "Resolved GH-42",
        "fixed https://github.com/pollinations/pollinations/issues/9",
    ]) {
        assert.deepEqual(
            validateSubmission(
                parseSubmission(
                    BODY.replace(description, `${description} ${phrase}`),
                ),
            ),
            [
                'App Description can\'t contain an issue-closing phrase such as "fixes #123"; reword it.',
            ],
        );
    }
    assert.deepEqual(
        validateSubmission(
            parseSubmission(
                BODY.replace("Sunflower Studio", "Sunflower closes #1"),
            ),
        ),
        [
            'App Name can\'t contain an issue-closing phrase such as "fixes #123"; reword it.',
        ],
    );
    for (const ok of [
        "Fixes typos and resolves bugs in your prompts.",
        "Closes the gap between ideas and images.",
    ]) {
        assert.deepEqual(
            validateSubmission(parseSubmission(BODY.replace(description, ok))),
            [],
        );
    }
});

test("requires a platform from the form", () => {
    for (const value of ["_No response_", "plugin"]) {
        assert.deepEqual(
            validateSubmission(
                parseSubmission(
                    BODY.replace("### Platform\nweb", `### Platform\n${value}`),
                ),
            ),
            ["Platform must be selected from the submission form."],
        );
    }
});

test("accepts an app URL, a repository, or both", () => {
    const repoOnly = parseSubmission(
        BODY.replace("https://example.com/app", "_No response_"),
    );
    assert.deepEqual(validateSubmission(repoOnly), []);
    assert.equal(buildApp(repoOnly, {}).url, null);
    assert.equal(
        buildApp(repoOnly, {}).repositoryUrl,
        "https://github.com/example/sunflower",
    );
    const appOnly = parseSubmission(
        BODY.replace("https://github.com/example/sunflower", "_No response_"),
    );
    assert.deepEqual(validateSubmission(appOnly), []);
    const neither = parseSubmission(
        BODY.replace("https://example.com/app", "_No response_").replace(
            "https://github.com/example/sunflower",
            "_No response_",
        ),
    );
    assert.deepEqual(validateSubmission(neither), [
        "Provide a valid public App URL, a GitHub Repository URL, or both.",
    ]);
});

test("preserves multiline textarea content", () => {
    const submission = parseSubmission(
        BODY.replace(
            "Creates images with the Pollinations API for collaborative design work.",
            "Creates images\nwith the Pollinations API for collaborative design work.",
        ),
    );
    assert.equal(
        submission.description,
        "Creates images with the Pollinations API for collaborative design work.",
    );
    assert.deepEqual(validateSubmission(submission), []);
});

test("rejects a description longer than the catalog shows", () => {
    const long = "x".repeat(253);
    const submission = parseSubmission(
        BODY.replace(
            /### App Description\n.*\n/,
            `### App Description\n${long}\n`,
        ),
    );
    assert.equal(submission.description.length, 253);
    assert.deepEqual(validateSubmission(submission), [
        "App Description is 253 characters; the catalog shows 200. Shorten it.",
    ]);
});

test("accepts a description that fits the catalog", () => {
    const exact = "y".repeat(200);
    const submission = parseSubmission(
        BODY.replace(
            /### App Description\n.*\n/,
            `### App Description\n${exact}\n`,
        ),
    );
    assert.deepEqual(validateSubmission(submission), []);
});

test("parses the optional quest reference", () => {
    const withQuest = (value) =>
        parseSubmission(`${BODY}\n\n### Quest\n${value}`);
    assert.equal(withQuest("#15600").quest, "15600");
    assert.equal(withQuest("15600").quest, "15600");
    assert.equal(withQuest("_No response_").quest, "");
    assert.deepEqual(validateSubmission(withQuest("the Krita one")), [
        "Quest must be a quest issue number such as #15600.",
    ]);
});

test("parses quest before the trailing credit footer", () => {
    const submission = parseSubmission(
        `${BODY}\n\n### Quest\n\n#17246\n\n---\n\n**Made with pollinations.ai**`,
    );
    assert.equal(submission.quest, "17246");
    assert.deepEqual(validateSubmission(submission), []);
});

test("reads single-line fields before a trailing note", () => {
    const expected = parseSubmission(BODY);
    for (const [label, key] of [
        ["App Name", "name"],
        ["App URL", "appUrl"],
        ["GitHub Repository URL", "repoUrl"],
        ["App Category", "category"],
        ["Platform", "platform"],
        ["App Language", "language"],
        ["Discord Username", "discord"],
    ]) {
        const submission = parseSubmission(
            BODY.replace(
                new RegExp(`(### ${label}\\n.*)`),
                "$1\n\n---\nHosted on Pollinations Sites.",
            ),
        );
        assert.equal(submission[key], expected[key], label);
        assert.deepEqual(validateSubmission(submission), [], label);
    }
});

test("builds the canonical catalog app", () => {
    const app = buildApp(parseSubmission(BODY), {
        githubUsername: "example",
        githubUserId: 123,
        submittedDate: "2026-07-01",
        issueUrl: "https://github.com/pollinations/pollinations/issues/1",
        approvedDate: "2026-07-02",
    });
    assert.equal(app.githubUsername, "example");
    assert.equal(app.githubUserId, "123");
    assert.equal(app.repositoryStars, null);
    assert.equal(app.byop, false);
    assert.equal(app.requests24h, 0);
});

test("publisher validation uses the approval snapshot and tolerates deleted users", () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "app-validator-"));
    const fakeGh = path.join(fakeBin, "gh");
    const otherBody = BODY.replace("Sunflower Studio", "Different App")
        .replace("https://example.com/app", "https://different.example/app")
        .replace(
            "https://github.com/example/sunflower",
            "https://github.com/example/different",
        );
    fs.writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "issue" && args[1] === "view") process.exit(90);
if (args[0] === "issue" && args[1] === "list") {
    console.log(${JSON.stringify(JSON.stringify([{ number: 2, body: otherBody, url: "https://github.com/pollinations/pollinations/issues/2", author: null }]))});
} else if (args[0] === "api") {
    console.log('{"id":123}');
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
                PATH: `${fakeBin}:${process.env.PATH}`,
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

    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.endsWith("\n"));
    const output = JSON.parse(result.stdout);
    assert.equal(output.submission.name, "Sunflower Studio");
    assert.deepEqual(output.app, {
        emoji: "🖼️",
        name: "Sunflower Studio",
        url: "https://example.com/app",
        description:
            "Creates images with the Pollinations API for collaborative design work.",
        language: "en",
        category: "image",
        platform: "web",
        githubUsername: "example",
        githubUserId: "123",
        repositoryUrl: "https://github.com/example/sunflower",
        repositoryStars: null,
        discordUsername: "sunflower",
        other: null,
        submittedDate: "2026-07-01",
        issueUrl: "https://github.com/pollinations/pollinations/issues/1",
        approvedDate: "2026-07-02",
        byop: false,
        requests24h: 0,
    });
});

test("a named quest must be open and carry a quest label", () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "app-validator-"));
    fs.writeFileSync(
        path.join(fakeBin, "gh"),
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "issue" && args[1] === "view") {
    console.log(JSON.stringify({ state: process.env.QUEST_STATE, labels: [{ name: process.env.QUEST_LABEL }] }));
} else if (args[0] === "issue" && args[1] === "list") {
    console.log("[]");
} else if (args[0] === "api") {
    console.log('{"id":123}');
} else {
    process.exit(91);
}
`,
        { mode: 0o755 },
    );
    const validate = (questState, questLabel) =>
        spawnSync(
            process.execPath,
            [
                ...screenshotStub(fakeBin),
                path.join(__dirname, "validate-submission.js"),
            ],
            {
                encoding: "utf8",
                env: {
                    ...process.env,
                    PATH: `${fakeBin}:${process.env.PATH}`,
                    QUEST_STATE: questState,
                    QUEST_LABEL: questLabel,
                    ISSUE_NUMBER: "1",
                    ISSUE_AUTHOR: "example",
                    ISSUE_BODY: `${BODY}\n\n### Quest\n#15600`,
                    ISSUE_CREATED_AT: "2026-07-01T00:00:00Z",
                    ISSUE_URL:
                        "https://github.com/pollinations/pollinations/issues/1",
                },
            },
        );
    const draft = validate("OPEN", "DRAFT-QUEST");
    const open = validate("OPEN", "QUEST");
    const closed = validate("CLOSED", "QUEST");
    fs.rmSync(fakeBin, { recursive: true, force: true });

    assert.equal(draft.status, 2, draft.stderr || draft.stdout);
    assert.equal(open.status, 0, open.stderr || open.stdout);
    assert.equal(JSON.parse(open.stdout).submission.quest, "15600");
    assert.equal(closed.status, 2, closed.stderr || closed.stdout);
    assert.deepEqual(JSON.parse(closed.stdout).errors, [
        "Quest #15600 is not an open community quest. Enter an open quest or leave the Quest field empty.",
    ]);
});

test("an empty Quest field followed by a separator is empty, not '---'", () => {
    // Real report from a submission that was rejected with
    // "Quest must be a quest issue number such as #15600" while the field was
    // left blank and the body continued after a horizontal rule.
    const body = `${BODY.replace(/\n### Discord Username\nsunflower$/, "")}

### Quest

---

Notes below the separator.`;
    const stars = `${BODY.replace(/\n### Discord Username\nsunflower$/, "")}

### Quest

* * *

Notes below the separator.`;
    const submission = parseSubmission(body);
    assert.equal(submission.quest, "");
    assert.deepEqual(validateSubmission(submission), []);
    assert.equal(parseSubmission(stars).quest, "");
});

test("a Quest value still parses with and without the hash", () => {
    const withHash = parseSubmission(`${BODY}\n\n### Quest\n#19181`);
    const withoutHash = parseSubmission(`${BODY}\n\n### Quest\n19181`);
    assert.equal(withHash.quest, "19181");
    assert.equal(withoutHash.quest, "19181");
});
