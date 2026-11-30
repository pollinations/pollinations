// !askpolli on GitHub: answers a question on an issue or pull request with the
// hosted Polli agent (the same agent as Polli on Discord, apps/agents/polli),
// and replies with a comment. Read-only: it only comments.
import { withoutToolCalls } from "../../apps/discord-bots/polli/context.js";

const API = "https://api.github.com";
const MODEL = "community/pollinations-ai/polli";
const MAX_DIFF = 20_000;

// The comment or issue text that asked, without the command.
export function questionFrom(eventName, event) {
    const text =
        eventName === "issues"
            ? `${event.issue.title}\n\n${event.issue.body ?? ""}`
            : eventName === "pull_request_review"
              ? event.review.body
              : event.comment.body;
    return text.replace(/(^|\s)!askpolli(?=\s|$)/g, "$1").trim();
}

export function targetOf(event) {
    const pull = event.pull_request ?? event.issue?.pull_request;
    return {
        number: event.pull_request?.number ?? event.issue.number,
        isPull: Boolean(pull),
    };
}

const MAX_THREAD_CHARS = 50_000;
const MAX_COMMENT_CHARS = 8_000;

// GitHub allows 65,536 characters per comment, so thirty of them can exceed
// any model context. Keep the newest comments that fit, and shorten each one.
export function threadText(comments) {
    const lines = comments.map((comment) => {
        const body = comment.body ?? "";
        const shortened =
            body.length > MAX_COMMENT_CHARS
                ? `${body.slice(0, MAX_COMMENT_CHARS - 1)}…`
                : body;
        return `@${comment.user?.login ?? "ghost"}: ${shortened}`;
    });
    const kept = [];
    let length = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const addition = lines[index].length + (kept.length ? 7 : 0);
        if (kept.length && length + addition > MAX_THREAD_CHARS) break;
        kept.unshift(lines[index]);
        length += addition;
    }
    return kept.join("\n\n---\n\n");
}

// What Polli reads: where it is, the thread so far, and for a PR the diff.
export function buildMessages({
    repo,
    target,
    item,
    comments,
    files,
    diff,
    asker,
    question,
}) {
    const kind = target.isPull ? "pull request" : "issue";
    const thread = threadText(comments);
    const parts = [
        `This question comes from GitHub, ${kind} ${repo}#${target.number}, not Discord. Answer in GitHub Markdown; normal links are fine.`,
        `Title: ${item.title}\nAuthor: @${item.user?.login ?? "ghost"}\n\n${item.body ?? ""}`,
        thread && `Comments so far:\n\n${thread}`,
        files?.length &&
            `Changed files:\n${files.map((f) => `${f.filename} (+${f.additions} -${f.deletions})`).join("\n")}`,
        diff &&
            `Diff${diff.length > MAX_DIFF ? " (trimmed)" : ""}:\n\`\`\`diff\n${diff.slice(0, MAX_DIFF)}\n\`\`\``,
    ].filter(Boolean);
    return [
        { role: "user", content: parts.join("\n\n") },
        {
            role: "user",
            content: `@${asker} asks: ${question || "What do you think?"}`,
        },
    ];
}

async function github(path, { token, accept, method = "GET", body } = {}) {
    const response = await fetch(`${API}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: accept ?? "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        body: body && JSON.stringify(body),
    });
    if (!response.ok)
        throw new Error(`GitHub ${method} ${path}: HTTP ${response.status}`);
    return accept?.includes("diff") ? response.text() : response.json();
}

// Polli's answer, or a short note when it cannot answer (402 = the Quest
// balance this key may use has run out).
export async function askPolli(messages, apiKey) {
    const response = await fetch(
        "https://gen.pollinations.ai/v1/chat/completions",
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ model: MODEL, messages }),
            signal: AbortSignal.timeout(300_000),
        },
    );
    if (response.status === 402)
        return "Polli's Quest balance for GitHub answers has run out, so it can't answer right now.";
    if (!response.ok)
        throw new Error(
            `Polli: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`,
        );
    const body = await response.json();
    return (
        withoutToolCalls(body.choices?.[0]?.message?.content ?? "") ||
        "(no answer)"
    );
}

export async function run(env) {
    const event = JSON.parse(env.GITHUB_EVENT_JSON);
    const repo = env.GITHUB_REPOSITORY;
    const token = env.GITHUB_TOKEN;
    const target = targetOf(event);
    const base = `/repos/${repo}`;
    const [item, comments] = await Promise.all([
        github(`${base}/issues/${target.number}`, { token }),
        github(`${base}/issues/${target.number}/comments?per_page=30`, {
            token,
        }),
    ]);
    const [files, diff] = target.isPull
        ? await Promise.all([
              github(`${base}/pulls/${target.number}/files?per_page=100`, {
                  token,
              }),
              github(`${base}/pulls/${target.number}`, {
                  token,
                  accept: "application/vnd.github.diff",
              }),
          ])
        : [];
    const messages = buildMessages({
        repo,
        target,
        item,
        comments: comments.filter((c) => c.user?.type !== "Bot"),
        files,
        diff,
        asker: event.sender.login,
        question: questionFrom(env.GITHUB_EVENT_NAME, event),
    });
    const answer = await askPolli(messages, env.POLLINATIONS_API_KEY);
    await github(`${base}/issues/${target.number}/comments`, {
        token,
        method: "POST",
        body: {
            body: `${answer}\n\n<sub>Polli, answering \`!askpolli\` from @${event.sender.login}</sub>`,
        },
    });
}

if (import.meta.url === `file://${process.argv[1]}`) await run(process.env);
