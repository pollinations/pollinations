#!/usr/bin/env node

// Holds the Pollinations key for the review agent. The agent runs in a
// container, so it can call this proxy but can't read the key from our process.
// Only the Messages API is forwarded, on one cheap model and a bounded number
// of times, so a prompt-injected agent can't spend much more than a review.
// It listens on docker0, so nothing outside this host can reach it.
const http = require("node:http");

const { POLLINATIONS_API_KEY } = process.env;
const MODEL = "openai/gpt-6-luna";
const MAX_REQUESTS = 60;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120_000;
let requests = 0;

async function readBoundedBody(req, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) return null;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
    try {
        // Parsed and sent to a fixed URL, so neither /v1/messages/../.. nor an
        // absolute request URL can take the key anywhere else.
        const { pathname } = new URL(req.url, "http://proxy");
        if (
            req.method !== "POST" ||
            pathname !== "/v1/messages" ||
            ++requests > MAX_REQUESTS
        ) {
            req.resume();
            res.writeHead(403).end();
            return;
        }
        const rawBody = await readBoundedBody(req, MAX_BODY_BYTES);
        if (rawBody === null) {
            res.writeHead(413).end();
            req.destroy();
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(rawBody);
        } catch {
            res.writeHead(400).end();
            return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            res.writeHead(400).end();
            return;
        }
        const body = { ...parsed, model: MODEL };
        const beta = req.headers["anthropic-beta"];
        const upstream = await fetch(
            "https://gen.pollinations.ai/v1/messages",
            {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "anthropic-version":
                        req.headers["anthropic-version"] ?? "2023-06-01",
                    ...(beta && { "anthropic-beta": beta }),
                    authorization: `Bearer ${POLLINATIONS_API_KEY}`,
                },
                body: JSON.stringify(body),
                redirect: "error",
                signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            },
        );
        res.writeHead(upstream.status, {
            "content-type":
                upstream.headers.get("content-type") ?? "application/json",
        });
        for await (const chunk of upstream.body ?? []) res.write(chunk);
        res.end();
    } catch (error) {
        // Logged for the workflow run, never sent back to the agent. On one
        // line, so a request body quoted in it can't start a workflow command.
        console.error(JSON.stringify(String(error)));
        if (!res.headersSent) res.writeHead(502);
        res.end();
    }
});

if (require.main === module) server.listen(8711, "172.17.0.1");

module.exports = server;
