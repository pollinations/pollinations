// Retrieval eval for the Repo MCP. Sends each question in questions.jsonl to the
// AI Search instance with the same options as search_code in worker.js and
// scores the ranked chunks against the gold path + anchor labels.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_AI_SEARCH_TOKEN=... node apps/mcp/repo/eval/run.js
//
// Floors (exit 1 below any), override with EVAL_MIN_RECALL5, EVAL_MIN_PASSAGE10,
// EVAL_MIN_MRR10, EVAL_MIN_IDENT_TOP3. EVAL_SLICE limits the run to one slice.
import { readFileSync } from "node:fs";
import { GITHUB_ITEM, pathForKey } from "../keys.js";

const INSTANCE = "pollinations-repo";
const LIMIT = 10;
const num = (name, fallback) => Number(process.env[name] ?? fallback);
const FLOORS = {
    "recall@5": num("EVAL_MIN_RECALL5", 0.85),
    "passage@10": num("EVAL_MIN_PASSAGE10", 0.8),
    "mrr@10": num("EVAL_MIN_MRR10", 0.65),
    "ident-top3": num("EVAL_MIN_IDENT_TOP3", 0.95),
};

export const loadQuestions = () =>
    readFileSync(new URL("questions.jsonl", import.meta.url), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));

// Distinct file paths in rank order.
const rankedPaths = (chunks) => [...new Set(chunks.map((c) => c.path))];

// chunks: [{path, content, revision}] best first. Returns per-question flags.
export function scoreQuestion(question, chunks) {
    const paths = rankedPaths(chunks.slice(0, LIMIT));
    const goldPaths = new Set(question.gold.map((g) => g.path));
    const firstGold = paths.findIndex((p) => goldPaths.has(p));
    return {
        recall5: firstGold >= 0 && firstGold < 5,
        passage10: chunks
            .slice(0, LIMIT)
            .some((c) =>
                question.gold.some(
                    (g) => g.path === c.path && c.content.includes(g.anchor),
                ),
            ),
        rr: firstGold >= 0 ? 1 / (firstGold + 1) : 0,
        top3: firstGold >= 0 && firstGold < 3,
        cited: chunks.every((c) => c.path && c.revision && c.content),
        // Line-anchored citations, only when the hits carry startLine.
        ...(chunks.some((c) => c.startLine !== undefined) && {
            lined: chunks.every((c) => c.startLine > 0),
        }),
    };
}

const mean = (xs) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;

export function summarize(scored) {
    const gold = scored.filter(({ question }) => question.gold.length);
    const ident = gold.filter(({ question }) => question.definition);
    return {
        "recall@5": mean(gold.map((s) => +s.flags.recall5)),
        "passage@10": mean(gold.map((s) => +s.flags.passage10)),
        "mrr@10": mean(gold.map((s) => s.flags.rr)),
        "ident-top3": mean(ident.map((s) => +s.flags.top3)),
        citations: mean(scored.map((s) => +s.flags.cited)),
        ...(scored.some((s) => "lined" in s.flags) && {
            "citation-lines": mean(
                scored
                    .filter((s) => "lined" in s.flags)
                    .map((s) => +s.flags.lined),
            ),
        }),
    };
}

async function search(query) {
    const {
        CLOUDFLARE_ACCOUNT_ID: account,
        CLOUDFLARE_AI_SEARCH_TOKEN: token,
    } = process.env;
    if (!account || !token)
        throw new Error(
            "Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_SEARCH_TOKEN.",
        );
    const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${account}/ai-search/namespaces/default/instances/${INSTANCE}/search`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                query,
                ai_search_options: {
                    retrieval: {
                        retrieval_type: "hybrid",
                        max_num_results: LIMIT,
                    },
                    reranking: { enabled: true, match_threshold: 0 },
                },
            }),
        },
    );
    const body = await response.json().catch(() => ({}));
    if (!body.success)
        throw new Error(
            `Search failed (HTTP ${response.status}): ${JSON.stringify(body.errors)}`,
        );
    return body.result.chunks.map(({ text, item }) => ({
        path: pathForKey(item.key),
        content: text,
        revision: item.metadata?.commit_sha,
    }));
}

async function main() {
    const slice = process.env.EVAL_SLICE;
    const questions = loadQuestions().filter(
        (q) => !slice || q.slice === slice,
    );
    const scored = [];
    for (const question of questions)
        scored.push({
            question,
            // As in search_code: issues and PRs only for the known-bug slice.
            flags: scoreQuestion(
                question,
                (await search(question.q)).filter(
                    (chunk) =>
                        GITHUB_ITEM.test(chunk.path) ===
                        (question.slice === "known-bug"),
                ),
            ),
        });
    const summary = summarize(scored);
    console.table(
        Object.fromEntries(
            Object.entries(summary).map(([metric, value]) => [
                metric,
                { value: value.toFixed(3), floor: FLOORS[metric] ?? "-" },
            ]),
        ),
    );
    for (const { question, flags } of scored)
        if (question.gold.length && !flags.passage10)
            console.log(`MISS ${question.id}: ${question.q}`);
    const below = Object.entries(FLOORS).filter(
        ([metric, floor]) => !(summary[metric] >= floor),
    );
    if (below.length) {
        console.error(`Below floor: ${below.map(([m]) => m).join(", ")}`);
        process.exit(1);
    }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
