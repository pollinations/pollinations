import { OAUTH_SCOPES } from "@shared/auth/authorize-config.ts";
import { getPublicOrigin } from "@shared/public-origin.ts";
import { MCP_SERVERS } from "@shared/registry/mcp.ts";
import { type Context, Hono } from "hono";
import { etag } from "hono/etag";
import type { Env } from "@/env.ts";
import { AGENT_SEARCH_INSTRUCTIONS } from "@/middleware/agent-discovery.ts";
import BYOP_SKILL from "../../../.claude/skills/bring-your-own-pollen/SKILL.md?raw";
import API_SKILL from "../../../.claude/skills/pollinations-api/SKILL.md?raw";
import SDK_SKILL from "../../../.claude/skills/pollinations-sdk/SKILL.md?raw";
import QUEST_CONTRIBUTOR_SKILL from "../../../.claude/skills/quest-contributor/SKILL.md?raw";
import CLI_SKILL from "../../../packages/polli-cli/SKILL.md?raw";
import { LLMS_FULL_TEXT } from "./docs.ts";
import { SERVER_CARD_MEDIA_TYPE } from "./mcp-card.ts";

// Agent Skills discovery (RFC 8615 well-known URI), schema v0.2.0:
// https://github.com/cloudflare/agent-skills-discovery-rfc
const SKILLS_SCHEMA =
    "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

// One entry per published skill; served at /agent-skills/<name>/SKILL.md.
const AGENT_SKILLS = [
    { name: "polli", markdown: CLI_SKILL },
    { name: "pollinations-api", markdown: API_SKILL },
    { name: "bring-your-own-pollen", markdown: BYOP_SKILL },
    { name: "quest-contributor", markdown: QUEST_CONTRIBUTOR_SKILL },
    { name: "pollinations-sdk", markdown: SDK_SKILL },
].map((skill) => ({
    ...skill,
    path: `/.well-known/agent-skills/${skill.name}/SKILL.md`,
    description:
        skill.markdown.match(/^description:\s*(.+)$/m)?.[1].trim() ?? "",
}));

async function sha256Hex(text: string): Promise<string> {
    const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(text),
    );
    return [...new Uint8Array(hash)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

// AI Catalog Level 2 (Discoverable Catalog) identifies the catalog operator.
// The identifier is the operator domain; documentation follows the serving
// origin, like the entries, so staging never points at production.
function buildCatalogHost(origin: string) {
    return {
        displayName: "Pollinations.ai",
        identifier: "pollinations.ai",
        documentationUrl: `${origin}/docs/llm.txt`,
    };
}

// One entry per hosted MCP server's Server Card. The SEP-2127 AI Catalog and
// the ARD manifest share this list, so the two can't drift. Both schemas
// require a per-entry displayName (ards-project/ard-spec, ai-catalog v1.0).
function buildCatalogEntries(origin: string) {
    return MCP_SERVERS.map((server) => ({
        identifier: `urn:air:pollinations.ai:mcp:${server.id}`,
        displayName: server.name,
        type: SERVER_CARD_MEDIA_TYPE,
        url: `${origin}/mcp/${server.id}/server-card`,
    }));
}

type DocsSection = {
    heading: string;
    parent: string;
    text: string;
};

// Split the one-file docs into searchable sections. Fenced code blocks are
// skipped so a shell comment cannot become a heading.
function parseDocsSections(markdown: string): DocsSection[] {
    const sections: DocsSection[] = [];
    let parent = "";
    let current: DocsSection | null = null;
    let inFence = false;
    for (const line of markdown.split("\n")) {
        if (line.startsWith("```")) inFence = !inFence;
        const heading = inFence ? null : /^(#{2,3})\s+(.+)$/.exec(line);
        if (heading) {
            if (current) sections.push(current);
            const level = heading[1].length;
            const title = heading[2].trim();
            if (level === 2) parent = title;
            current = {
                heading: title,
                parent: level === 3 ? parent : "",
                text: "",
            };
        } else if (current) {
            current.text += `${line}\n`;
        }
    }
    if (current) sections.push(current);
    return sections.filter((section) => section.text.trim().length > 0);
}

const DOC_SECTIONS = parseDocsSections(LLMS_FULL_TEXT);

function searchDocs(query: string, limit = 5): DocsSection[] {
    const normalized = query.toLowerCase();
    const terms = normalized
        .split(/[^a-z0-9]+/)
        .filter((term) => term.length >= 2);
    if (terms.length === 0) return [];
    return DOC_SECTIONS.map((section) => {
        const title = `${section.parent} ${section.heading}`.toLowerCase();
        const body = section.text.toLowerCase();
        let score = 0;
        for (const term of terms) {
            const titleHits = title.split(term).length - 1;
            const bodyHits = body.split(term).length - 1;
            score += titleHits * 8 + Math.min(bodyHits, 25);
        }
        if (title.includes(normalized)) score += 20;
        if (body.includes(normalized)) score += 10;
        return { section, score };
    })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((entry) => entry.section);
}

// Search for Agents: a site-wide Markdown search endpoint that saves an agent
// from crawling every docs page. The Cloudflare convention is GET ?q= plus an
// Accept-Query header and a leading "# Search results for:" heading.
function searchForAgents(c: Context<Env>): Response {
    const origin = getPublicOrigin(c);
    const query = (c.req.query("q") ?? "").trim().replace(/\s+/g, " ");
    const headers = {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "Accept-Query": "?q=",
    };
    if (!query) {
        return c.body(
            [
                "# Search results for: (no query)",
                "",
                AGENT_SEARCH_INSTRUCTIONS,
                "",
                `Call \`GET ${origin}/.well-known/search?q={query}\` with a keyword or question.`,
                "",
                "## Suggested queries",
                "",
                "- authentication",
                "- image generation",
                "- rate limits",
                "- mcp",
                "- publish an agent",
            ].join("\n"),
            200,
            headers,
        );
    }
    const results = searchDocs(query);
    const lines = [`# Search results for: ${query}`, ""];
    if (results.length === 0) {
        lines.push(
            "No matching sections. Try a broader query or read the full docs:",
            "",
            `- [Full docs](${origin}/llms-full.txt)`,
            `- [API guide](${origin}/docs/llm.txt)`,
        );
    } else {
        lines.push(
            `Found ${results.length} matching section${results.length === 1 ? "" : "s"} in the Pollinations docs.`,
            "",
        );
        results.forEach((section, index) => {
            const title = section.parent
                ? `${section.parent} → ${section.heading}`
                : section.heading;
            const text = section.text.trim().slice(0, 1200);
            lines.push(
                `## ${index + 1}. ${title}`,
                "",
                text,
                "",
                `Source: ${origin}/docs/llm.txt`,
                "",
            );
        });
    }
    return c.body(lines.join("\n"), 200, headers);
}

export const wellKnownRoutes = new Hono<Env>()
    // SEP-2127 AI Catalog: one entry per hosted MCP server's Server Card.
    .get("/ai-catalog.json", etag(), (c) => {
        const origin = getPublicOrigin(c);
        c.header("Content-Type", "application/ai-catalog+json; charset=utf-8");
        c.header("Cache-Control", "public, max-age=3600");
        return c.body(
            JSON.stringify(
                {
                    specVersion: "1.0",
                    host: buildCatalogHost(origin),
                    entries: buildCatalogEntries(origin),
                },
                null,
                2,
            ),
        );
    })
    // Agentic Resource Discovery manifest: the canonical entry source path;
    // the ai-catalog.json predecessor path stays for compatibility.
    .get("/ard.json", etag(), (c) => {
        const origin = getPublicOrigin(c);
        c.header("Content-Type", "application/json; charset=utf-8");
        c.header("Cache-Control", "public, max-age=3600");
        return c.body(
            JSON.stringify({ entries: buildCatalogEntries(origin) }, null, 2),
        );
    })
    .get("/agent-skills/index.json", async (c) => {
        c.header("Cache-Control", "public, max-age=3600");
        return c.json({
            $schema: SKILLS_SCHEMA,
            skills: await Promise.all(
                AGENT_SKILLS.map(async (skill) => ({
                    name: skill.name,
                    type: "skill-md",
                    description: skill.description,
                    url: skill.path,
                    digest: `sha256:${await sha256Hex(skill.markdown)}`,
                })),
            ),
        });
    })
    .get("/agent-skills/:name/SKILL.md", (c) => {
        const skill = AGENT_SKILLS.find((s) => s.name === c.req.param("name"));
        if (!skill) return c.notFound();
        c.header("Content-Type", "text/markdown; charset=utf-8");
        c.header("Cache-Control", "public, max-age=3600");
        return c.body(skill.markdown);
    })
    .get("/search", (c) => searchForAgents(c))
    .get("/api-catalog", (c) => {
        // RFC 9727 API catalog (linkset): lets agents discover the OpenAPI
        // schema and the plain-text API guide without prior URL knowledge.
        // The origin follows the serving host (staging serves staging), like
        // llms.txt.
        const origin = getPublicOrigin(c);
        c.header(
            "Content-Type",
            'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
        );
        c.header("Cache-Control", "public, max-age=3600");
        // RFC 9727 section 2: HEAD must answer with an api-catalog Link.
        c.header(
            "Link",
            `<${origin}/.well-known/api-catalog>; rel="api-catalog"`,
        );
        return c.body(
            JSON.stringify({
                linkset: [
                    {
                        anchor: origin,
                        "service-desc": [
                            {
                                href: `${origin}/openapi.json`,
                                type: "application/json",
                            },
                        ],
                        "service-doc": [
                            {
                                href: `${origin}/docs/llm.txt`,
                                type: "text/plain",
                            },
                        ],
                    },
                ],
            }),
        );
    })
    .get("/oauth-protected-resource", (c) => {
        // RFC 9728: tells an agent that hits a 401 here which authorization
        // server issues keys. enter hosts the RFC 8414 metadata.
        const origin = getPublicOrigin(c);
        c.header("Cache-Control", "public, max-age=3600");
        return c.json({
            resource: origin,
            authorization_servers: [
                origin.replace("gen.pollinations.ai", "enter.pollinations.ai"),
            ],
            scopes_supported: [...OAUTH_SCOPES],
            bearer_methods_supported: ["header"],
            resource_name: "Pollinations API",
            resource_documentation: `${origin}/docs/llm.txt`,
        });
    });
