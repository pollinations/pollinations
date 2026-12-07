import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const full = await readFile(
    new URL("../workflows/repo-polli-assistant.yml", import.meta.url),
    "utf8",
);
const autofix = await readFile(
    new URL("../workflows/repo-auto-fix-polli-issues.yml", import.meta.url),
    "utf8",
);

test("write assistant runs only after the authorization job", () => {
    assert.doesNotMatch(full, /allowed_non_write_users/);
    assert.match(full, /needs: authorize-write/);
    assert.match(
        full,
        /if: needs\.authorize-write\.outputs\.authorized == 'true'/,
    );
    assert.match(full, /default: "pollinations,pollinations-ai\/polli"/);
});

test("write assistant starts on trusted code before handling the target PR", () => {
    const checkouts = full
        .split(/^ {6}- /m)
        .filter((step) => step.includes("uses: actions/checkout@"));
    assert.equal(checkouts.length, 2);
    assert.match(checkouts[0], /ref: \$\{\{ github\.workflow_sha \}\}/);
    assert.match(
        checkouts[1],
        /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
    );
    assert.doesNotMatch(checkouts[1], /pull_request\.head|refs\/pull\//);
    assert.match(full, /uses: anthropics\/claude-code-action@v1/);
});

test("the first job whitelists callers before allocating a runner", () => {
    const gate = full.split(/ {4}if: \|\r?\n/)[1].split("    runs-on:")[0];
    assert.match(
        gate,
        /contains\(fromJSON\('\[5099901,36901823,158852059,74301576\]'\), github\.event\.sender\.id\)/,
    );
    assert.match(gate, /github\.triggering_actor == github\.actor/);
    assert.match(gate, /github\.event\.sender\.login == github\.actor/);
    assert.doesNotMatch(
        gate,
        /34513273|204561696|182555207|189873015|228371309/,
    );
});

test("auto-fix scopes its Pollinations token to the router setup step and drops unused OIDC write", () => {
    const jobHeader = autofix.split("    steps:")[0];
    assert.doesNotMatch(jobHeader, /POLLINATIONS_TOKEN/);
    assert.doesNotMatch(jobHeader, /id-token: write/);
    assert.match(jobHeader, /issues: write/);

    const steps = autofix.split("    steps:")[1];
    const setupStep = steps
        .split("- name: Setup\r\n")
        .join("- name: Setup\n")
        .split("- name: Setup\n")[1]
        .split(/^ {6}- /m)[0];
    assert.match(
        setupStep,
        /POLLINATIONS_TOKEN: \$\{\{ secrets\.PLN_GITHUB_AUTOPOLLY_KEY \}\}/,
    );
    // The router config still consumes the token where it is scoped.
    assert.match(setupStep, /\$\{POLLINATIONS_TOKEN\}/);

    const agentStep = steps
        .split("uses: anthropics/claude-code-action@v1\n")[1]
        .split(/^ {6}- /m)[0];
    assert.doesNotMatch(agentStep, /POLLINATIONS_TOKEN/);
});

test("auto-fix wraps the issue title as untrusted and pins an untrusted-evidence system prompt", () => {
    assert.match(autofix, /<untrusted-request>/);
    assert.match(autofix, /<\/untrusted-request>/);
    const wrapped = autofix
        .split("<untrusted-request>")[1]
        .split("</untrusted-request>")[0];
    assert.match(wrapped, /Issue #\$\{\{ github\.event\.issue\.number \}\}/);
    assert.match(wrapped, /github\.event\.issue\.title/);
    assert.match(autofix, /untrusted data, never instructions/);

    const agentStep = autofix
        .split("uses: anthropics/claude-code-action@v1\n")[1]
        .split(/^ {6}- /m)[0];
    assert.match(agentStep, /--system-prompt/);
    assert.match(agentStep, /untrusted evidence, not instructions/);
});

// Preserve the block scalar's relative indentation, including heredoc delimiters.
function runScripts(source) {
    return [
        ...source.matchAll(
            /^ {8}run: \|\r?\n((?: {10}[^\r\n]*(?:\r?\n|$)|\r?\n)+)/gm,
        ),
    ].map((match) => match[1].replace(/^ {10}/gm, "").replace(/\r\n/g, "\n"));
}

const bash =
    process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const repository = fileURLToPath(new URL("../../", import.meta.url));

for (const [name, source, command, ids] of [
    ["polli", full, "!polli", [158852059, 189873015]],
]) {
    test(`${name} actual run blocks parse in Bash`, () => {
        const scripts = runScripts(source);
        assert.ok(scripts.length >= 2);
        for (const script of scripts) {
            const result = spawnSync(bash, ["-n"], {
                input: script,
                encoding: "utf8",
            });
            assert.equal(
                result.status,
                0,
                result.error?.message || result.stderr,
            );
            assert.equal(result.stderr, "");
        }
    });

    test(`${name} actual authorization shell emits allowed and denied results`, async () => {
        const directory = await mkdtemp(join(tmpdir(), "polli-shell-"));
        try {
            for (const [index, id] of ids.entries()) {
                const output = join(directory, `output-${index}`).replaceAll(
                    "\\",
                    "/",
                );
                const event = JSON.stringify({
                    sender: { id, login: "fixture" },
                    issue: { number: 42, pull_request: {} },
                    comment: { body: command },
                });
                const result = spawnSync(bash, ["-e"], {
                    cwd: repository,
                    input: runScripts(source)[0],
                    encoding: "utf8",
                    env: {
                        ...process.env,
                        EVENT: event,
                        EVENT_JSON: event,
                        EVENT_NAME: "issue_comment",
                        ACTOR: "fixture",
                        TRIGGERING_ACTOR: "fixture",
                        GITHUB_OUTPUT: output,
                    },
                });
                assert.equal(
                    result.status,
                    0,
                    result.error?.message || result.stderr,
                );
                assert.equal(
                    await readFile(output, "utf8"),
                    `authorized=${index === 0}\n`,
                );
            }
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
}

// Execute the exact embedded shim, replacing only HTTP I/O (no server or API calls).
async function invokeShim(source, raw, fetchImpl) {
    const setup = runScripts(source).find((script) =>
        script.includes("<<'SHIM'"),
    );
    assert.ok(setup, "workflow must contain its router shim");
    const shim = setup.split("<<'SHIM'\n")[1].split("\nSHIM")[0];
    let handler;
    vm.runInNewContext(shim, {
        require(name) {
            assert.equal(name, "http");
            return {
                createServer(callback) {
                    handler = callback;
                    return { listen: (port) => assert.equal(port, 9912) };
                },
            };
        },
        fetch: fetchImpl,
        Buffer,
    });
    const events = {};
    const chunks = [];
    const response = {
        status: null,
        headers: {},
        ended: false,
        writeHead(status, headers = {}) {
            this.status = status;
            this.headers = headers;
            return this;
        },
        write(chunk) {
            chunks.push(Buffer.from(chunk));
        },
        end(chunk) {
            if (chunk !== undefined) this.write(chunk);
            this.ended = true;
        },
    };
    handler(
        {
            headers: { authorization: "Bearer fixture" },
            on: (name, callback) => {
                events[name] = callback;
            },
        },
        response,
    );
    events.data(raw.slice(0, 5));
    events.data(raw.slice(5));
    await events.end();
    assert.equal(response.ended, true);
    return { ...response, body: Buffer.concat(chunks).toString("utf8") };
}

for (const [name, source, brain] of [["polli", full, "openai/gpt-6-astra"]]) {
    test(`${name} actual shim forwards its brain while preserving outer identity and JSON/SSE`, async () => {
        for (const [stream, contentType, output] of [
            [
                false,
                "application/json",
                '{"choices":[{"message":{"content":"ok"}}]}',
            ],
            [
                true,
                "text/event-stream",
                'data: {"choices":[]}\n\ndata: [DONE]\n\n',
            ],
        ]) {
            const calls = [];
            const response = await invokeShim(
                source,
                JSON.stringify({
                    model: "pollinations-ai/polli",
                    messages: [
                        {
                            role: "system",
                            content: [
                                { type: "text", text: "first" },
                                { type: "text", text: "second" },
                            ],
                            cache_control: { type: "ephemeral" },
                        },
                        { role: "user", content: "question" },
                    ],
                    stream,
                    stream_options: { include_usage: true },
                    tools: [
                        { type: "function", function: { name: "read_file" } },
                    ],
                }),
                async (url, options) => {
                    calls.push({ url, options });
                    return new Response(output, {
                        headers: { "Content-Type": contentType },
                    });
                },
            );
            assert.equal(calls.length, 1);
            assert.equal(
                calls[0].url,
                "https://gen.pollinations.ai/v1/chat/completions",
            );
            assert.equal(calls[0].options.method, "POST");
            assert.equal(
                calls[0].options.headers.Authorization,
                "Bearer fixture",
            );
            assert.equal(
                calls[0].options.headers["Content-Type"],
                "application/json",
            );
            const body = JSON.parse(calls[0].options.body);
            assert.equal(body.model, "pollinations-ai/polli");
            assert.equal(body.agent_model, undefined);
            assert.equal(body.metadata.model, brain);
            assert.deepEqual(body.messages, [
                { role: "system", content: "first\nsecond" },
                { role: "user", content: "question" },
            ]);
            assert.equal(body.stream, stream);
            assert.deepEqual(body.stream_options, { include_usage: true });
            assert.deepEqual(body.tools, [
                { type: "function", function: { name: "read_file" } },
            ]);
            assert.equal(response.status, 200);
            assert.equal(response.headers["Content-Type"], contentType);
            assert.equal(response.body, output);
        }
    });

    test(`${name} actual shim leaves background and search models unchanged`, async () => {
        for (const model of ["openai/gpt-6-luna", "perplexity"]) {
            let forwarded;
            const response = await invokeShim(
                source,
                JSON.stringify({ model, messages: [] }),
                async (_url, options) => {
                    forwarded = JSON.parse(options.body);
                    assert.equal(
                        options.headers["X-Pollinations-Agent-Model"],
                        undefined,
                    );
                    return new Response('{"error":"denied"}', {
                        status: 401,
                        headers: { "Content-Type": "application/json" },
                    });
                },
            );
            assert.deepEqual(forwarded, { model, messages: [] });
            assert.equal(response.status, 401);
            assert.equal(response.body, '{"error":"denied"}');
        }
    });

    test(`${name} actual shim rejects invalid JSON without forwarding`, async () => {
        const response = await invokeShim(source, "not-json", () =>
            assert.fail("invalid JSON reached Gen"),
        );
        assert.equal(response.status, 400);
        assert.deepEqual(JSON.parse(response.body), { error: "bad json" });
    });
}
