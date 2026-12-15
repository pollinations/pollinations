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

async function fetchLlmTxt(): Promise<string> {
    const res = await fetch(LLM_TXT_URL, {
        signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
        throw new Error(`${res.status} ${res.statusText}`);
    }
    return res.text();
}

// The docs link of an endpoint's operation, e.g. #tag/text/POST/v1/chat/completions,
// found in the OpenAPI schema; the docs home when the endpoint isn't there.
// A hash link works whether or not the docs give each section its own path.
async function endpointDocsUrl(endpoint: string): Promise<string> {
    const res = await fetch(`${DOCS_URL}/open-api/generate-schema`, {
        signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return DOCS_URL;
    const { paths = {} } = (await res.json()) as {
        paths?: Record<string, Record<string, { tags?: string[] }>>;
    };
    const keys = Object.keys(paths);
    const wanted = `/${endpoint.replace(/^\//, "")}`;
    // /image means /image/{prompt}, not /image/models
    const path = [
        wanted,
        ...keys.filter((key) => key.startsWith(`${wanted}/{`)),
        ...keys.filter((key) => key.startsWith(`${wanted}/`)),
    ].find((key) => key in paths);
    const [method, operation] =
        Object.entries(path ? paths[path] : {}).find(
            ([, op]) => op?.tags?.length,
        ) ?? [];
    const tag = operation?.tags?.[0];
    if (!path || !method || !tag) return DOCS_URL;
    const slug = tag
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    return `${DOCS_URL}#tag/${slug}/${method.toUpperCase()}${encodeURI(path)}`;
}

function headingMatchesExactPath(heading: string, endpoint: string): boolean {
    const escaped = endpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Do not match a longer endpoint that shares this path as a prefix.
    return new RegExp(
        `(?<![A-Za-z0-9_./-])${escaped}(?![A-Za-z0-9_/-])`,
        "i",
    ).test(heading);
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
    .action(async (endpoint: string | undefined, opts: { open?: boolean }) => {
        // Default: print to terminal. --open: launch browser.
        if (!opts.open) {
            try {
                const doc = await fetchLlmTxt();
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
                    const hasExactHeading =
                        endpoint.startsWith("/") &&
                        sections.some(
                            (section) =>
                                /^#{1,6} /.test(section) &&
                                headingMatchesExactPath(
                                    section.split("\n")[0],
                                    endpoint,
                                ),
                        );
                    // The preamble before the first heading is not a section title.
                    const headingMatches: string[] = [];
                    let selectedLevel = 0;
                    for (const section of sections) {
                        const level = section.match(/^(#{1,6}) /)?.[1].length;
                        if (!level) continue;
                        const heading = section.split("\n")[0];
                        const matches = hasExactHeading
                            ? headingMatchesExactPath(heading, endpoint)
                            : heading.toLowerCase().includes(needle);
                        // Keep a matching heading's children in the same block.
                        if (selectedLevel && level > selectedLevel) {
                            headingMatches[headingMatches.length - 1] +=
                                section;
                        } else if (matches) {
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
            ? await endpointDocsUrl(endpoint).catch(() => DOCS_URL)
            : DOCS_URL;

        printInfo(`Opening ${chalk.underline(url)}`);
        await open(url);
    });
