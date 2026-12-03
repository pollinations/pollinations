import chalk from "chalk";
import { Command } from "commander";
import open from "open";
import { BASE_URL } from "../lib/config.js";
import {
    ExitSignal,
    fail,
    getOutputMode,
    printError,
    printInfo,
    printResult,
} from "../lib/output.js";

const DOCS_URL = `${BASE_URL}/docs`;
const LLM_TXT_URL = `${BASE_URL}/docs/llm.txt`;
const AGENT_SKILLS_INDEX_URL = `${BASE_URL}/.well-known/agent-skills/index.json`;

interface AgentSkillEntry {
    name: string;
    description: string;
    url: string;
}

async function fetchText(url: string): Promise<string> {
    const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
        throw new Error(`${res.status} ${res.statusText}`);
    }
    return res.text();
}

// Light markdown polish for human terminals. Agents get raw text via --json or piped output.
function styleMarkdown(md: string): string {
    return md
        .replace(/^(#{1,6}) (.+)$/gm, (_, hashes: string, text: string) =>
            chalk.hex("#a78bfa").bold(`${hashes} ${text}`),
        )
        .replace(/```([\s\S]*?)```/g, (block) => chalk.dim(block))
        .replace(/`([^`\n]+)`/g, (_, code: string) => chalk.cyan(code));
}

export const docsCommand = new Command("docs")
    .description("Show Pollinations API documentation")
    .argument(
        "[endpoint]",
        "Filter docs to a specific endpoint (e.g. /image, /v1/chat/completions)",
    )
    .option("--open", "Open documentation in browser instead of printing")
    .option("--skills", "List published Pollinations Agent Skills")
    .option("--skill <name>", "Print a specific Agent Skill SKILL.md")
    .action(
        async (
            endpoint: string | undefined,
            opts: { open?: boolean; skills?: boolean; skill?: string },
        ) => {
            if (opts.skills) {
                try {
                    const data = JSON.parse(
                        await fetchText(AGENT_SKILLS_INDEX_URL),
                    ) as { skills?: AgentSkillEntry[] };
                    const skills = (data.skills ?? []).map((s) => ({
                        name: s.name,
                        description: s.description,
                        url: s.url.startsWith("http")
                            ? s.url
                            : `${BASE_URL}${s.url}`,
                    }));
                    if (getOutputMode() === "json") {
                        printResult({ skills });
                    } else {
                        for (const s of skills) {
                            process.stdout.write(
                                `${s.name} — ${s.description}\n  ${s.url}\n`,
                            );
                        }
                    }
                } catch (err) {
                    fail("Failed to fetch agent skills", err);
                }
                return;
            }

            if (opts.skill) {
                try {
                    const name = opts.skill.trim();
                    if (!/^[a-z0-9-]+$/i.test(name)) {
                        fail(`Invalid skill name "${opts.skill}"`);
                    }
                    const md = await fetchText(
                        `${BASE_URL}/.well-known/agent-skills/${encodeURIComponent(name)}/SKILL.md`,
                    );
                    if (getOutputMode() === "json") {
                        printResult({ skill: name, content: md });
                    } else {
                        process.stdout.write(
                            process.stdout.isTTY ? styleMarkdown(md) : md,
                        );
                        if (!md.endsWith("\n")) process.stdout.write("\n");
                    }
                } catch (err) {
                    fail(`Failed to fetch skill "${opts.skill}"`, err);
                }
                return;
            }

            // Default: print to terminal. --open: launch browser.
            if (!opts.open) {
                try {
                    const doc = await fetchText(LLM_TXT_URL);
                const isJson = getOutputMode() === "json";

                let content = doc;
                if (endpoint) {
                    const sections = [""];
                    let inFence = false;
                    for (const line of doc.split(/(?<=\n)/)) {
                        if (line.startsWith("```")) inFence = !inFence;
                        // Shell comments inside examples are not headings.
                        if (!inFence && /^#{1,6} /.test(line)) {
                            sections.push("");
                        }
                        sections[sections.length - 1] += line;
                    }
                    const needle = endpoint.replace(/^\//, "").toLowerCase();
                    // The preamble before the first heading is not a section title.
                    const headingMatches: string[] = [];
                    let selectedLevel = 0;
                    for (const section of sections) {
                        const level = section.match(/^(#{1,6}) /)?.[1].length;
                        if (!level) continue;
                        // Keep a matching heading's children in the same block.
                        if (selectedLevel && level > selectedLevel) {
                            headingMatches[headingMatches.length - 1] +=
                                section;
                        } else if (
                            section
                                .split("\n")[0]
                                .toLowerCase()
                                .includes(needle)
                        ) {
                            selectedLevel = level;
                            headingMatches.push(section);
                        } else {
                            selectedLevel = 0;
                        }
                    }
                    const matches = headingMatches.length
                        ? headingMatches
                        : sections.filter((s) =>
                              s.toLowerCase().includes(needle),
                          );

                    if (matches.length === 0) {
                        printError(`No docs found matching "${endpoint}"`);
                        printInfo(
                            `Available endpoints can be found with: polli docs`,
                        );
                        throw new ExitSignal(1);
                    }

                    content = matches.join("\n");
                }

                if (isJson) {
                    printResult({ endpoint: endpoint ?? null, content });
                } else {
                    process.stdout.write(
                        process.stdout.isTTY ? styleMarkdown(content) : content,
                    );
                    process.stdout.write("\n");
                }
            } catch (err) {
                fail("Failed to fetch docs", err);
            }
            return;
        }

        // --open: launch browser
        const url = endpoint
            ? `${DOCS_URL}#tag/${encodeURIComponent(endpoint.replace(/^\//, ""))}`
            : DOCS_URL;

        printInfo(`Opening ${chalk.underline(url)}`);
        await open(url);
        },
    );
