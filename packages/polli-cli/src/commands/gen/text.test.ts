import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { setOutputMode } from "../../lib/output.js";
import { createTextCommand } from "./text.js";

const completion = {
    choices: [{ message: { content: "hello" } }],
    model: "server-model",
    usage: { total_tokens: 7 },
};
const stream = [
    'data: {"model":"server-model","choices":[{"delta":{"content":"hello"}}]}',
    'data: {"model":"server-model","choices":[],"usage":{"total_tokens":7}}',
    "data: [DONE]",
    "",
].join("\n\n");

const originalStdoutTTY = process.stdout.isTTY;
const originalStdinTTY = process.stdin.isTTY;
const folders: string[] = [];

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setOutputMode("human");
    setKeyOverride(undefined);
    Object.defineProperty(process.stdout, "isTTY", {
        configurable: true,
        value: originalStdoutTTY,
    });
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalStdinTTY,
    });
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

async function run(
    args: string[],
    tty: boolean,
    json = true,
    fixtures: { completion?: unknown; stream?: string } = {},
) {
    Object.defineProperty(process.stdout, "isTTY", {
        configurable: true,
        value: tty,
    });
    Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: true,
    });
    setKeyOverride("sk_test");
    setOutputMode(json ? "json" : "human");
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        output.push(String(value));
        return true;
    });
    const errors: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((value) => {
        errors.push(String(value));
        return true;
    });
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        requests.push(body);
        return body.stream
            ? new Response(fixtures.stream ?? stream, {
                  headers: { "content-type": "text/event-stream" },
              })
            : Response.json(fixtures.completion ?? completion);
    });
    await createTextCommand().parseAsync(["hi", ...args], { from: "user" });
    return {
        request: requests[0],
        output: output.join(""),
        stderr: errors.join(""),
    };
}

describe("gen text output", () => {
    it.each([{ choices: [] }, { choices: [{}] }, { choices: [null] }])(
        "does not overwrite output for a malformed chat response ($choices)",
        async (response) => {
            const folder = mkdtempSync(join(tmpdir(), "polli-text-test-"));
            folders.push(folder);
            const file = join(folder, "reply.txt");
            writeFileSync(file, "previous response");

            await expect(
                run(["--output", file], false, true, { completion: response }),
            ).rejects.toThrow();
            expect(process.stderr.write).toHaveBeenCalledWith(
                expect.stringContaining("no usable first choice"),
            );
            expect(readFileSync(file, "utf-8")).toBe("previous response");
        },
    );

    it("buffers JSON by default when stdout is piped", async () => {
        const { request, output } = await run([], false);
        expect(request.stream).toBeUndefined();
        expect(JSON.parse(output)).toEqual({
            content: "hello",
            model: "server-model",
            tokens: 7,
        });
    });

    it("uses server metadata when streaming is explicitly requested", async () => {
        const { request, output } = await run(["--stream"], false);
        expect(request.stream).toBe(true);
        expect(JSON.parse(output)).toEqual({
            content: "hello",
            model: "server-model",
            tokens: 7,
        });
    });

    it("buffers in a TTY when --no-stream is requested", async () => {
        const { request } = await run(["--no-stream"], true);
        expect(request.stream).toBeUndefined();
    });

    it("emits metadata after writing a text file in JSON mode", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-text-test-"));
        folders.push(folder);
        const file = join(folder, "reply.txt");
        const { request, output } = await run(["--output", file], false);
        expect(request.stream).toBeUndefined();
        expect(readFileSync(file, "utf8")).toBe("hello");
        expect(JSON.parse(output)).toEqual({
            path: file,
            size: 5,
            model: "server-model",
            tokens: 7,
        });
    });

    it("rejects an empty --output before the request is sent", async () => {
        setKeyOverride("sk_test");
        setOutputMode("json");
        const errors: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            errors.push(String(value));
            return true;
        });
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);

        await expect(
            createTextCommand().parseAsync(["hi", "--output", ""], {
                from: "user",
            }),
        ).rejects.toThrow();

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(errors.join("")).toContain("empty output path");
    });

    it("rejects an existing directory as --output before the request is sent", async () => {
        const folder = mkdtempSync(join(tmpdir(), "polli-text-test-"));
        folders.push(folder);
        const directory = join(folder, "existing-directory");
        mkdirSync(directory);

        setKeyOverride("sk_test");
        setOutputMode("json");
        const errors: string[] = [];
        vi.spyOn(process.stderr, "write").mockImplementation((value) => {
            errors.push(String(value));
            return true;
        });
        // The command must stop before fetchGen: generation is billed before the
        // response is saved, so reaching the network would already cost credits.
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);

        await expect(
            createTextCommand().parseAsync(["hi", "--output", directory], {
                from: "user",
            }),
        ).rejects.toThrow();

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(errors.join("")).toContain("it is a directory, not a file");
    });
});

describe("gen text truncation warning", () => {
    const sse = (events: unknown[]) =>
        [
            ...events.map((event) => `data: ${JSON.stringify(event)}`),
            "data: [DONE]",
            "",
        ].join("\n\n");

    it.each([
        ["length", true],
        ["stop", false],
    ])("warns only when finish_reason is %s", async (reason, warns) => {
        const buffered = await run([], false, true, {
            completion: {
                ...completion,
                choices: [
                    { message: { content: "partial" }, finish_reason: reason },
                ],
            },
        });
        const streamed = await run(["--stream"], false, true, {
            stream: sse([
                {
                    model: "server-model",
                    choices: [
                        {
                            delta: { content: "partial" },
                            finish_reason: reason,
                        },
                    ],
                },
                // Usage and empty choices can follow the finish reason.
                { choices: [], usage: { total_tokens: 7 } },
                { choices: [{ delta: {}, finish_reason: null }] },
            ]),
        });
        for (const { output, stderr } of [buffered, streamed]) {
            expect(JSON.parse(output).content).toBe("partial");
            expect(stderr.includes("output token limit")).toBe(warns);
        }
    });

    it("prints a refusal-only completion instead of empty output", async () => {
        const refusal = "I cannot help with that request.";
        const buffered = await run([], false, true, {
            completion: {
                ...completion,
                choices: [{ message: { content: null, refusal } }],
            },
        });
        const streamed = await run(["--stream"], false, true, {
            stream: sse([{ choices: [{ delta: { refusal } }] }]),
        });
        for (const { output } of [buffered, streamed])
            expect(JSON.parse(output).content).toBe(refusal);
    });

    it("fails when a completion finishes in error", async () => {
        const failed = {
            finish_reason: "error",
            error: { message: "Provider failed" },
        };
        for (const [args, fixtures] of [
            [
                [],
                {
                    completion: {
                        ...completion,
                        choices: [
                            { message: { content: "partial" }, ...failed },
                        ],
                    },
                },
            ],
            [
                ["--stream"],
                {
                    stream: sse([
                        { choices: [{ delta: { content: "partial" } }] },
                        { choices: [{ delta: {}, ...failed }] },
                    ]),
                },
            ],
        ] as const) {
            await expect(
                run([...args], false, true, fixtures),
            ).rejects.toThrow();
            vi.restoreAllMocks();
        }
    });
});

it("does not print successful JSON when a streamed event is malformed", async () => {
    await expect(
        run(["--stream"], false, true, {
            stream: 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {invalid-json}\n\ndata: [DONE]\n\n',
        }),
    ).rejects.toMatchObject({ code: 1 });
    expect(process.stdout.write).not.toHaveBeenCalled();
});
