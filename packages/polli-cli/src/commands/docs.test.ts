import open from "open";
import { afterEach, expect, it, vi } from "vitest";
import { setOutputMode } from "../lib/output.js";
import { docsCommand } from "./docs.js";

vi.mock("open", () => ({ default: vi.fn() }));

const originalTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setOutputMode("human");
    if (originalTTY)
        Object.defineProperty(process.stdout, "isTTY", originalTTY);
    else delete (process.stdout as unknown as Record<string, unknown>).isTTY;
});

it.each(["/v1/chat/completions", "/v1/models", "models"])(
    "finds %s in section bodies without splitting fenced examples",
    async (endpoint) => {
        const section = [
            "## API endpoints",
            "| POST /v1/chat/completions | Chat |",
            "| GET /v1/models | Models |",
            "```bash",
            "# POST /v1/chat/completions",
            "curl https://gen.pollinations.ai/v1/chat/completions",
            "## GET /v1/models",
            "curl https://gen.pollinations.ai/v1/models",
            "```",
            "",
        ].join("\n");
        const modelsSection = "## Models\nCatalog documentation.\n";
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response(
                        `${section}${modelsSection}## Unrelated\nModels are mentioned here.\n`,
                    ),
                ),
        );
        const write = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        setOutputMode("json");

        await docsCommand.parseAsync([endpoint], { from: "user" });

        expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual({
            endpoint,
            content: endpoint === "models" ? modelsSection : section,
        });
    },
);

it.each([
    [
        "/v1/audio/speech",
        "#### `POST` `/v1/audio/speech` — Generate Audio\nSpeech docs.\n",
    ],
    [
        "/v1/audio/speech/with-timestamps",
        "#### `POST` `/v1/audio/speech/with-timestamps` — Generate Speech with Timestamps\nTimestamp docs.\n",
    ],
])(
    "returns only the exact endpoint operation for %s",
    async (endpoint, expected) => {
        const speech =
            "#### `POST` `/v1/audio/speech` — Generate Audio\nSpeech docs.\n";
        const timestamps =
            "#### `POST` `/v1/audio/speech/with-timestamps` — Generate Speech with Timestamps\nTimestamp docs.\n";
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response(`## Audio\n${speech}${timestamps}`),
                ),
        );
        const write = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        setOutputMode("json");

        await docsCommand.parseAsync([endpoint], { from: "user" });

        expect(JSON.parse(String(write.mock.calls[0][0])).content).toBe(
            expected,
        );
    },
);

it("keeps raw Markdown when piped", async () => {
    const markdown = "## Chat\nUse `model` to select a model.\n";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(markdown)));
    Object.defineProperty(process.stdout, "isTTY", {
        configurable: true,
        value: false,
    });
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);

    await docsCommand.parseAsync([], { from: "user" });

    expect(write.mock.calls[0][0]).toBe(markdown);
});

it.each(["MCP Servers", "MCP", "Connect a client"])(
    "keeps subsections once and stops at the next peer for %s",
    async (endpoint) => {
        const client = [
            "### Connect a client",
            "Use a Streamable HTTP client.",
            "#### Claude Code MCP",
            "```bash",
            "# MCP setup",
            "claude mcp add --transport http pollinations https://gen.pollinations.ai/mcp/pollinations",
            "```",
            "",
        ].join("\n");
        const chapter = [
            "## MCP Servers",
            "Hosted tools.",
            "### MCP quick start",
            "Run polli mcp install claude.",
            client,
            "### Permissions",
            "Provide a Pollinations key.",
            "",
        ].join("\n");
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response(
                        `Preamble about MCP.\n## Earlier\nEarlier docs.\n${chapter}## Sandboxes\nUnrelated docs.\n`,
                    ),
                ),
        );
        const write = vi
            .spyOn(process.stdout, "write")
            .mockImplementation(() => true);
        setOutputMode("json");

        await docsCommand.parseAsync([endpoint], { from: "user" });

        expect(JSON.parse(String(write.mock.calls[0][0])).content).toBe(
            endpoint === "Connect a client" ? `${client}\n` : chapter,
        );
    },
);

it.each([
    ["/image", "### Image (URL)\nimage example\n"],
    ["/text", "### Text (Python)\ntext example\n"],
    ["/audio", "### Audio (cURL)\naudio example\n"],
])("does not print the preamble for %s", async (endpoint, section) => {
    vi.stubGlobal(
        "fetch",
        vi
            .fn()
            .mockResolvedValue(
                new Response(
                    [
                        "> Generate text, images, video, audio, and embeddings.",
                        "",
                        "**Base URL:** https://gen.pollinations.ai",
                        "",
                        "## Quick Start",
                        "",
                        "### Image (URL)\nimage example",
                        "### Text (Python)\ntext example",
                        "### Audio (cURL)\naudio example",
                        "",
                    ].join("\n"),
                ),
            ),
    );
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("json");

    await docsCommand.parseAsync([endpoint], { from: "user" });

    expect(JSON.parse(String(write.mock.calls[0][0])).content).toBe(section);
});

it.each([
    ["/v1/chat/completions", "#tag/text/POST/v1/chat/completions"],
    ["/image", "#tag/image/GET/image/%7Bprompt%7D"],
    ["/nope", ""],
])("opens the operation of %s in the docs", async (endpoint, hash) => {
    const paths = {
        "/v1/chat/completions": { post: { tags: ["Text"] } },
        "/image/models": { get: { tags: ["Models"] } },
        "/image/{prompt}": { get: { tags: ["Image"] } },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ paths })));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await docsCommand.parseAsync([endpoint, "--open"], { from: "user" });

    expect(open).toHaveBeenLastCalledWith(
        `https://gen.pollinations.ai/docs${hash}`,
    );
});
