import { readFileSync } from "node:fs";
import chalk from "chalk";
import { Command } from "commander";
import { gen, requireKey } from "../lib/api.js";
import { BASE_URL } from "../lib/config.js";
import {
    ExitSignal,
    getOutputMode,
    printError,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

type AgentBase = {
    id: string;
    name: string;
    // The exact string to pass as `model` when calling this agent, e.g.
    // "community/octocat/my-agent". Null only for agents predating the
    // GitHub-linked-owner requirement.
    model: string | null;
    title: string;
    description: string | null;
    visibility: "private" | "unlisted" | "public";
    createdAt: string;
    updatedAt: string;
};

type PromptAgent = AgentBase & {
    type: "prompt_agent";
    systemPrompt: string;
    baseModel: string;
    mcpServers: string[];
};

type CodeAgent = AgentBase & {
    type: "code_agent";
    repository: string;
    deployedCommitSha: string;
};

type Agent = PromptAgent | CodeAgent;

function readConfig(path: string): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(
            readFileSync(path, "utf8").replace(/^\uFEFF/, ""),
        );
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("config must be a JSON object");
        }
        return parsed as Record<string, unknown>;
    } catch (error) {
        printError(
            `Failed to read agent config: ${error instanceof Error ? error.message : "unknown"}`,
        );
        throw new ExitSignal(1);
    }
}

export function agentBody(
    configPath: string | undefined,
    opts: Record<string, unknown>,
): Record<string, unknown> {
    if (
        opts.visibility !== undefined &&
        opts.visibility !== "private" &&
        opts.visibility !== "unlisted" &&
        opts.visibility !== "public"
    ) {
        printError("--visibility must be 'private', 'unlisted', or 'public'");
        throw new ExitSignal(1);
    }
    return {
        ...(configPath && readConfig(configPath)),
        ...(opts.name !== undefined && { name: opts.name }),
        ...(opts.title !== undefined && { title: opts.title }),
        ...(opts.description !== undefined && {
            description: opts.description,
        }),
        ...(opts.visibility !== undefined && {
            visibility: opts.visibility,
        }),
    };
}

function printAgents(agents: Agent[]): void {
    if (getOutputMode() === "json") {
        printResult(agents);
        return;
    }
    printTable(
        agents.map((agent) => ({
            id: chalk.dim(agent.id),
            name: agent.name,
            model: agent.model
                ? chalk.hex("#a78bfa").bold(agent.model)
                : chalk.dim("- (link GitHub to get a callable model name)"),
            type: agent.type,
            base_model: agent.type === "prompt_agent" ? agent.baseModel : "-",
            visibility: agent.visibility,
            pollinations_tools:
                agent.type === "prompt_agent"
                    ? agent.mcpServers.includes("pollinations")
                        ? "yes"
                        : "no"
                    : "built in",
        })),
        [
            "id",
            "name",
            "model",
            "type",
            "base_model",
            "visibility",
            "pollinations_tools",
        ],
    );
}

const list = new Command("list")
    .description("List agents owned by your account")
    .action(async () => {
        const key = requireKey();
        try {
            const response = await gen<{ data: Agent[] }>("/account/agents", {
                apiKey: key,
            });
            printAgents(response.data ?? []);
        } catch (error) {
            printError(
                `Failed to list agents: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

const get = new Command("get")
    .description("Get an agent owned by your account")
    .argument("<id>", "Agent id")
    .action(async (id) => {
        const key = requireKey();
        try {
            const agent = await gen<Agent>(
                `/account/agents/${encodeURIComponent(id)}`,
                { apiKey: key },
            );
            if (getOutputMode() === "json") printResult(agent);
            else printAgents([agent]);
        } catch (error) {
            printError(
                `Failed to get agent: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

const create = new Command("create")
    .description("Create a managed agent")
    .requiredOption(
        "--config <file>",
        "JSON agent config file sent directly to the API",
    )
    .option("--name <name>", "Prompt-agent callable model name")
    .option("--title <title>", "Prompt-agent catalog title")
    .option("--description <text>", "Prompt-agent description")
    .option(
        "--visibility <visibility>",
        "Agent visibility: private (default), unlisted, or public",
    )
    .action(async (opts) => {
        const key = requireKey();
        const body = agentBody(opts.config, opts);
        try {
            const agent = await gen<Agent>("/account/agents", {
                apiKey: key,
                method: "POST",
                body,
            });
            if (getOutputMode() === "json") printResult(agent);
            else {
                printSuccess(`Agent created: ${agent.id}`);
                printAgents([agent]);
                if (agent.model) {
                    printInfo(
                        `Call it with model: ${agent.model}\n` +
                            "It can take a minute or two to become callable while the model catalog refreshes " +
                            '— if you get "Invalid model or alias" right away, just wait and retry rather than ' +
                            "running `agents sync` (that only redeploys code-agent source, it doesn't speed this up).",
                    );
                } else {
                    printInfo(
                        "This agent has no callable model name yet: link a GitHub account to your Pollinations " +
                            "account and it will get one automatically (check with `agents get`).",
                    );
                }
            }
        } catch (error) {
            printError(
                `Failed to create agent: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

const update = new Command("update")
    .description("Update an agent; fields you leave out keep their values")
    .argument("<id>", "Agent id")
    .option(
        "--config <file>",
        'JSON with only the fields to change, e.g. {"systemPrompt": "..."}',
    )
    .option("--name <name>", "Callable model name")
    .option("--title <title>", "Display title shown in the catalog")
    .option("--description <text>", "Agent description; empty clears it")
    .option(
        "--visibility <visibility>",
        "Agent visibility: private, unlisted, or public",
    )
    .action(async (id, opts) => {
        const key = requireKey();
        const body = agentBody(opts.config, opts);
        try {
            const agent = await gen<Agent>(
                `/account/agents/${encodeURIComponent(id)}`,
                {
                    apiKey: key,
                    method: "PATCH",
                    body,
                },
            );
            if (getOutputMode() === "json") printResult(agent);
            else {
                printSuccess(`Agent updated: ${agent.id}`);
                printAgents([agent]);
                printInfo(
                    "It can take a minute or two before this is callable.",
                );
            }
        } catch (error) {
            printError(
                `Failed to update agent: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

const remove = new Command("delete")
    .description("Delete an agent and its model registration")
    .argument("<id>", "Agent id")
    .action(async (id) => {
        const key = requireKey();
        try {
            await gen<{ id: string }>(
                `/account/agents/${encodeURIComponent(id)}`,
                { apiKey: key, method: "DELETE" },
            );
            printSuccess(`Agent deleted: ${id}`);
            if (getOutputMode() === "json") printResult({ id });
        } catch (error) {
            printError(
                `Failed to delete agent: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

function responseText(body: unknown): string | undefined {
    if (!body || typeof body !== "object" || !("output" in body)) {
        return undefined;
    }
    const output = (body as { output?: unknown }).output;
    if (!Array.isArray(output)) return undefined;
    const text = output
        .flatMap((item) => {
            if (
                !item ||
                typeof item !== "object" ||
                (item as { type?: unknown }).type !== "message"
            ) {
                return [];
            }
            const content = (item as { content?: unknown }).content;
            if (!Array.isArray(content)) return [];
            return content
                .filter(
                    (part) =>
                        part &&
                        typeof part === "object" &&
                        (part as { type?: unknown }).type === "output_text" &&
                        typeof (part as { text?: unknown }).text === "string",
                )
                .map((part) => (part as { text: string }).text);
        })
        .join("");
    return text || undefined;
}

async function writeAgentResponse(response: Response, stream: boolean) {
    if (!response.ok) {
        const body = await response.text().catch(() => "");
        printError(
            `Agent failed (${response.status}${response.statusText ? ` ${response.statusText}` : ""})${body ? `: ${body}` : ""}`,
        );
        throw new ExitSignal(1);
    }
    if (!response.body) return;

    const contentType = response.headers.get("content-type") ?? "";
    if (
        stream ||
        contentType.includes("text/event-stream") ||
        !contentType.includes("application/json")
    ) {
        for await (const chunk of response.body) {
            process.stdout.write(chunk);
        }
        return;
    }

    const text = await response.text();
    if (getOutputMode() === "json") {
        try {
            process.stdout.write(
                `${JSON.stringify(JSON.parse(text), null, 2)}\n`,
            );
        } catch {
            process.stdout.write(
                `${JSON.stringify({ body: text }, null, 2)}\n`,
            );
        }
        return;
    }
    try {
        const reply = responseText(JSON.parse(text));
        process.stdout.write(`${reply ?? text}\n`);
    } catch {
        process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    }
}

const run = new Command("run")
    .description("Run a code agent locally against Pollinations")
    .argument("<file>", "Path to agent.ts or agent.js")
    .argument("<prompt>", "Message to send to the agent")
    .option("--model <model>", "Model id in the local request", "local")
    .option("--stream", "Request a streaming Responses response")
    .action(async (file: string, prompt: string, opts) => {
        const key = requireKey();
        try {
            const { runAgentFile } = await import("../lib/agent-runner.js");
            const response = await runAgentFile({
                filePath: file,
                prompt,
                baseUrl: BASE_URL,
                apiKey: key,
                model: opts.model,
                stream: Boolean(opts.stream),
            });
            await writeAgentResponse(response, Boolean(opts.stream));
        } catch (error) {
            if (error instanceof ExitSignal) throw error;
            printError(
                `Failed to run agent: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

const sync = new Command("sync")
    .description("Deploy the latest revision of a code agent")
    .argument("<id>", "Agent id")
    .action(async (id) => {
        const key = requireKey();
        try {
            const result = await gen<{
                updated: boolean;
                deployedCommitSha: string;
            }>(`/account/agents/${encodeURIComponent(id)}/sync`, {
                apiKey: key,
                method: "POST",
            });
            if (getOutputMode() === "json") printResult(result);
            else {
                printSuccess(
                    result.updated
                        ? `Agent deployed at ${result.deployedCommitSha}`
                        : `Agent already uses ${result.deployedCommitSha}`,
                );
            }
        } catch (error) {
            printError(
                `Failed to sync agent: ${error instanceof Error ? error.message : "unknown"}`,
            );
            throw new ExitSignal(1);
        }
    });

export const agentsCommand = new Command("agents")
    .description("Manage agents")
    .addCommand(list)
    .addCommand(get)
    .addCommand(create)
    .addCommand(update)
    .addCommand(run)
    .addCommand(sync)
    .addCommand(remove);
