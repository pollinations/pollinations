import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../lib/config.js";
import { setOutputMode } from "../lib/output.js";
import { agentBody, agentsCommand } from "./agents.js";

describe("agentBody", () => {
    it("sends only listing fields when update has no config", () => {
        expect(agentBody(undefined, { title: "Renamed" })).toEqual({
            title: "Renamed",
        });
    });

    it("accepts unlisted visibility", () => {
        expect(agentBody(undefined, { visibility: "unlisted" })).toEqual({
            visibility: "unlisted",
        });
    });

    it("combines prompt config with listing fields", () => {
        const directory = mkdtempSync(join(tmpdir(), "polli-agent-"));
        const config = join(directory, "agent.json");
        writeFileSync(
            config,
            JSON.stringify({
                systemPrompt: "Answer briefly.",
                baseModel: "openai-fast",
                mcpServers: ["pollinations"],
            }),
        );

        expect(
            agentBody(config, {
                name: "brief-agent",
                title: "Brief Agent",
                description: "Concise answers",
                visibility: "private",
            }),
        ).toEqual({
            systemPrompt: "Answer briefly.",
            baseModel: "openai-fast",
            mcpServers: ["pollinations"],
            name: "brief-agent",
            title: "Brief Agent",
            description: "Concise answers",
            visibility: "private",
        });
    });

    it("does not add listing fields or override config visibility through Commander defaults", () => {
        const directory = mkdtempSync(join(tmpdir(), "polli-code-agent-"));
        const config = join(directory, "code-agent.json");
        writeFileSync(
            config,
            JSON.stringify({
                type: "code_agent",
                repository: "https://github.com/example/agent",
                visibility: "public",
            }),
        );

        const create = agentsCommand.commands.find(
            (command) => command.name() === "create",
        );
        if (!create) throw new Error("Missing agents create command");
        create.parseOptions(["--config", config]);

        expect(agentBody(config, create.opts())).toEqual({
            type: "code_agent",
            repository: "https://github.com/example/agent",
            visibility: "public",
        });
    });
});

it("loads UTF-8 agent config files saved with a byte-order mark", () => {
    const directory = mkdtempSync(join(tmpdir(), "polli-agent-bom-"));
    try {
        const config = join(directory, "agent.json");
        writeFileSync(
            config,
            '\uFEFF{"title":"Example","visibility":"private"}',
        );
        expect(agentBody(config, {})).toEqual({
            title: "Example",
            visibility: "private",
        });
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

describe("agents run", () => {
    it("prints the Responses JSON in --json mode", async () => {
        const directory = mkdtempSync(join(tmpdir(), "polli-run-agent-"));
        try {
            const file = join(directory, "agent.ts");
            writeFileSync(
                file,
                `
export default () =>
    Response.json({
        output: [
            {
                type: "message",
                content: [{ type: "output_text", text: "Hello locally" }],
            },
        ],
    });
`,
            );
            setKeyOverride("sk_test");
            setOutputMode("json");
            const output: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation((value) => {
                output.push(String(value));
                return true;
            });

            await agentsCommand.parseAsync(["run", file, "Hi"], {
                from: "user",
            });

            expect(JSON.parse(output.join(""))).toEqual({
                output: [
                    {
                        type: "message",
                        content: [
                            { type: "output_text", text: "Hello locally" },
                        ],
                    },
                ],
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it("streams Responses events when --stream is requested", async () => {
        const directory = mkdtempSync(join(tmpdir(), "polli-run-agent-"));
        try {
            const file = join(directory, "agent.ts");
            writeFileSync(
                file,
                `
export default () =>
    new Response(
        new ReadableStream({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        'event: response.output_text.delta\\ndata: {"delta":"Hi"}\\n\\n',
                    ),
                );
                controller.close();
            },
        }),
        { headers: { "content-type": "text/event-stream" } },
    );
`,
            );
            setKeyOverride("sk_test");
            const output: string[] = [];
            vi.spyOn(process.stdout, "write").mockImplementation((value) => {
                output.push(
                    typeof value === "string"
                        ? value
                        : Buffer.from(value).toString("utf8"),
                );
                return true;
            });

            await agentsCommand.parseAsync(["run", file, "Hi", "--stream"], {
                from: "user",
            });

            expect(output.join("")).toBe(
                'event: response.output_text.delta\ndata: {"delta":"Hi"}\n\n',
            );
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});
