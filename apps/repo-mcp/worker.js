import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The index is written on every push to main by
// .github/workflows/vectorize-code-embeddings.yml (apps/polli/scripts/embed_code.py).
// The query must use the same embedding model and size.
const EMBED_MODEL = "qwen3-embedding-8b";
const EMBED_DIMENSIONS = 1536;
const REPO = "pollinations/pollinations";
const MAX_LINES = 400;
const MAX_FILE_BYTES = 512 * 1024;

const json = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
});

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");
const lineUrl = (path, start, end, ref = "main") =>
    `https://github.com/${REPO}/blob/${ref}/${encodePath(path)}#L${start}-L${end}`;

async function embed(query, env, authorization) {
    const base = (
        env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai"
    ).replace(/\/+$/, "");
    const response = await fetch(`${base}/v1/embeddings`, {
        method: "POST",
        headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            model: EMBED_MODEL,
            input: query,
            dimensions: EMBED_DIMENSIONS,
        }),
    });
    if (!response.ok)
        throw new Error(
            `Embedding the query failed with HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
        );
    return (await response.json()).data[0].embedding;
}

async function searchCode({ query, limit }, env, authorization) {
    const { matches } = await env.CODE_INDEX.query(
        await embed(query, env, authorization),
        { topK: limit, returnMetadata: "all" },
    );
    return {
        results: matches
            // The indexer stores no text for the rare chunk over Vectorize's metadata cap.
            .filter(({ metadata }) => metadata?.content)
            .map(({ score, metadata: m }) => ({
                path: m.file_path,
                startLine: m.start_line,
                endLine: m.end_line,
                language: m.language,
                score: Math.round(score * 1000) / 1000,
                // The commit the chunk was indexed from, so the link shows these
                // exact lines even after the file changed or was deleted on main.
                revision: m.git_sha,
                url: lineUrl(m.file_path, m.start_line, m.end_line, m.git_sha),
                content: m.content,
            })),
    };
}

async function readFile({ path, startLine, endLine }) {
    const response = await fetch(
        `https://raw.githubusercontent.com/${REPO}/main/${encodePath(path)}`,
    );
    if (response.status === 404)
        throw new Error(`${path} does not exist on main.`);
    if (!response.ok)
        throw new Error(`GitHub returned HTTP ${response.status} for ${path}.`);
    const text = await response.text();
    if (text.length > MAX_FILE_BYTES)
        throw new Error(`${path} is larger than 512 KiB.`);
    const lines = text.split("\n");
    if (startLine > lines.length)
        throw new Error(
            `startLine ${startLine} is past the end of ${path} (${lines.length} lines).`,
        );
    if (endLine !== undefined && endLine < startLine)
        throw new Error("endLine must not be before startLine.");
    const end = Math.min(
        endLine ?? Number.POSITIVE_INFINITY,
        startLine + MAX_LINES - 1,
        lines.length,
    );
    return {
        path,
        startLine,
        endLine: end,
        totalLines: lines.length,
        url: lineUrl(path, startLine, end),
        content: lines.slice(startLine - 1, end).join("\n"),
    };
}

// A repository path: no leading slash, no empty, "." or ".." segments.
const repoPath = z
    .string()
    .min(1)
    .max(300)
    .refine(
        (path) =>
            path
                .split("/")
                .every((part) => part && part !== "." && part !== ".."),
        "Use a path relative to the repository root, such as gen.pollinations.ai/src/index.ts.",
    );

function buildServer(env, authorization) {
    const server = new McpServer({ name: "repo-mcp", version: "0.1.0" });
    const annotations = {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
    };
    server.registerTool(
        "search_code",
        {
            description:
                "Semantic search over the pollinations/pollinations repository on main: code, docs, configs and agent guidance. " +
                'Ask in plain language ("where is image billing calculated"). Returns up to `limit` chunks of up to 50 lines with path, line range and a GitHub link. ' +
                "Use read_file to see more of a file.",
            inputSchema: z.object({
                query: z.string().min(1).max(2000),
                limit: z.number().int().min(1).max(10).default(5),
            }),
            annotations,
        },
        async (args) => json(await searchCode(args, env, authorization)),
    );
    server.registerTool(
        "read_file",
        {
            description: `Read lines of a file in pollinations/pollinations on main, at most ${MAX_LINES} lines per call. Line numbers start at 1.`,
            inputSchema: z.object({
                path: repoPath,
                startLine: z.number().int().min(1).default(1),
                endLine: z.number().int().min(1).optional(),
            }),
            annotations,
        },
        async (args) => json(await readFile(args)),
    );
    return server;
}

// Private service binding only. Gen owns caller auth and rate limits, and
// forwards the caller's key, which pays for the query embedding.
export default {
    fetch(request, env) {
        if (new URL(request.url).pathname !== "/")
            return new Response("Not found", { status: 404 });
        const authorization = request.headers.get("authorization");
        return createMcpHandler(() => buildServer(env, authorization), {
            legacy: "stateless",
        }).fetch(request);
    },
};
