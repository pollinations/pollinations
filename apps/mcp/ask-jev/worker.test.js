import assert from "node:assert/strict";
import test from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import worker from "./worker.js";

const TOKEN = "sk_test_request_scoped";
const EXPECTED_TOOLS = ["jev_decide"];

function localFetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return worker.fetch(request);
}

async function connectClient(options = {}, token = TOKEN) {
    const client = new Client(
        { name: "ask-jev-mcp-worker-test", version: "0.0.1" },
        { capabilities: {}, ...options },
    );
    const transport = new StreamableHTTPClientTransport(
        new URL("https://ask-jev-mcp.pollinations.ai"),
        {
            fetch: localFetch,
            requestInit: {
                headers: { Authorization: `Bearer ${token}` },
            },
        },
    );
    await client.connect(transport);
    return client;
}

test("serves health and requires bearer auth", async () => {
    const health = await worker.fetch(
        new Request("https://ask-jev-mcp.pollinations.ai/health"),
    );
    assert.equal(health.status, 200);
    assert.equal((await health.json()).endpoint, "/");

    const unauthorized = await worker.fetch(
        new Request("https://ask-jev-mcp.pollinations.ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        }),
    );
    assert.equal(unauthorized.status, 401);
    assert.equal(
        unauthorized.headers.get("www-authenticate"),
        'Bearer realm="gen.pollinations.ai"',
    );

    const oldEndpoint = await worker.fetch(
        new Request("https://ask-jev-mcp.pollinations.ai/mcp"),
    );
    assert.equal(oldEndpoint.status, 404);
});

test("serves current and 2025 Streamable HTTP without sessions", async () => {
    const modern = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    assert.equal(modern.getProtocolEra(), "modern");
    const modernTools = (await modern.listTools()).tools;
    assert.deepEqual(
        modernTools.map(({ name }) => name).sort(),
        EXPECTED_TOOLS,
    );
    await modern.close();

    const legacy = await connectClient();
    assert.equal(legacy.getProtocolEra(), "legacy");
    assert.deepEqual(
        (await legacy.listTools()).tools.map(({ name }) => name).sort(),
        EXPECTED_TOOLS,
    );
    await legacy.close();
});

test("rejects JSON-RPC batches", async () => {
    const response = await worker.fetch(
        new Request("https://ask-jev-mcp.pollinations.ai", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify([
                { jsonrpc: "2.0", id: 1, method: "tools/list" },
            ]),
        }),
    );
    assert.equal(response.status, 400);
});

const QUESTIONS = {
    department: {
        type: "choice",
        instructions: "Which team should handle this?",
        criteria: { billing: "Payment issues", technical: "Product failures" },
    },
    frustration: {
        type: "score",
        instructions: "How frustrated is the customer?",
        criteria: ["Calm", "Frustrated", "Very angry"],
    },
    is_urgent: {
        type: "noul",
        instructions: "Does this convey urgency?",
        criteria: { true: "A deadline is stated", false: "No deadline" },
    },
};

const ANSWERS = {
    department: {
        type: "choice",
        choice: "technical",
        confidence: 0.85,
        probabilities: { billing: 0.08, technical: 0.92 },
    },
    frustration: {
        type: "score",
        score: 1.6,
        legend: { 0: "Calm", 1: "Frustrated", 2: "Very angry" },
        confidence: 0.78,
        probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 },
    },
    is_urgent: { type: "noul", noul: 0.98 },
};

function decisionResponse(answers = ANSWERS) {
    return Response.json({
        id: "dec-test",
        model: "typesafe/jev-1.14",
        provider: "TypeSafe",
        answers,
        usage: { input_tokens: 312, output_tokens: 48 },
    });
}

test("sends native state and questions to the decisions endpoint", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (input, init) => {
        calls++;
        assert.equal(
            String(input),
            "https://gen.pollinations.ai/alpha/decisions",
        );
        assert.equal(init.method, "POST");
        assert.equal(
            new Headers(init.headers).get("authorization"),
            `Bearer ${TOKEN}`,
        );
        assert.equal(
            new Headers(init.headers).get("content-type"),
            "application/json",
        );
        const body = JSON.parse(init.body);
        assert.deepEqual(body, {
            model: "typesafe/jev-1.14",
            state: "My payouts have been failing for 3 days.",
            questions: QUESTIONS,
        });
        return decisionResponse();
    });
    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    t.after(() => client.close());
    const result = await client.callTool({
        name: "jev_decide",
        arguments: {
            state: "My payouts have been failing for 3 days.",
            questions: QUESTIONS,
        },
    });
    assert.notEqual(result.isError, true);
    assert.equal(calls, 1);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    assert.deepEqual(JSON.parse(result.content[0].text), ANSWERS);
});

test("forwards a chosen decision model", async (t) => {
    let model;
    t.mock.method(globalThis, "fetch", async (_input, init) => {
        model = JSON.parse(init.body).model;
        return decisionResponse({ is_urgent: ANSWERS.is_urgent });
    });
    const client = await connectClient();
    t.after(() => client.close());
    const result = await client.callTool({
        name: "jev_decide",
        arguments: {
            model: "respan/span-01-lite",
            state: "Please fix this before noon.",
            questions: { is_urgent: QUESTIONS.is_urgent },
        },
    });
    assert.notEqual(result.isError, true);
    assert.equal(model, "respan/span-01-lite");
});

test("preserves optional noul criteria in the decision request", async (t) => {
    const criteriaCases = [
        { true: "Explicitly time-sensitive", false: "No urgency expressed" },
        { true: "A deadline is stated" },
        { false: "No deadline is stated" },
        { true: "A deadline is stated", false: null },
    ];
    const seen = [];
    t.mock.method(globalThis, "fetch", async (_input, init) => {
        seen.push(JSON.parse(init.body).questions.is_urgent.criteria);
        return decisionResponse({ is_urgent: ANSWERS.is_urgent });
    });
    const client = await connectClient();
    t.after(() => client.close());
    for (const criteria of criteriaCases) {
        const result = await client.callTool({
            name: "jev_decide",
            arguments: {
                state: "Please fix this before noon.",
                questions: {
                    is_urgent: { ...QUESTIONS.is_urgent, criteria },
                },
            },
        });
        assert.notEqual(result.isError, true);
        assert.deepEqual(JSON.parse(result.content[0].text), {
            is_urgent: ANSWERS.is_urgent,
        });
    }
    assert.deepEqual(seen, criteriaCases);
});

test("keeps bearer tokens scoped to concurrent requests", async (t) => {
    const seenAuthorizations = new Set();
    t.mock.method(globalThis, "fetch", async (input, init) => {
        assert.equal(
            String(input),
            "https://gen.pollinations.ai/alpha/decisions",
        );
        const authorization = new Headers(init.headers).get("authorization");
        seenAuthorizations.add(authorization);
        return decisionResponse({
            is_urgent: {
                type: "noul",
                noul: authorization === "Bearer pk_first" ? 0.1 : 0.9,
            },
        });
    });
    const options = { versionNegotiation: { mode: "auto" } };
    const firstClient = await connectClient(options, "pk_first");
    const secondClient = await connectClient(options, "sk_second");
    t.after(() => Promise.all([firstClient.close(), secondClient.close()]));
    const request = {
        name: "jev_decide",
        arguments: {
            state: "Help",
            questions: { is_urgent: QUESTIONS.is_urgent },
        },
    };
    const [first, second] = await Promise.all([
        firstClient.callTool(request),
        secondClient.callTool(request),
    ]);
    assert.deepEqual(JSON.parse(first.content[0].text), {
        is_urgent: { type: "noul", noul: 0.1 },
    });
    assert.deepEqual(JSON.parse(second.content[0].text), {
        is_urgent: { type: "noul", noul: 0.9 },
    });
    assert.deepEqual(
        seenAuthorizations,
        new Set(["Bearer pk_first", "Bearer sk_second"]),
    );
});

test("accepts native string, object, and array instructions and rubric values", async (t) => {
    const richQuestions = {
        department: {
            type: "choice",
            instructions: { question: "Which team?", context: "Routing" },
            criteria: {
                billing: { covers: "Payments", examples: ["invoice"] },
                technical: ["Product failures"],
                other: null,
            },
        },
        frustration: {
            type: "score",
            instructions: ["How frustrated?", "Pick a level"],
            criteria: ["Calm", { level: "Frustrated" }, "Very angry"],
        },
    };
    let content;
    t.mock.method(globalThis, "fetch", async (_input, init) => {
        content = JSON.parse(init.body);
        return decisionResponse({
            department: ANSWERS.department,
            frustration: ANSWERS.frustration,
        });
    });
    const client = await connectClient();
    t.after(() => client.close());
    const result = await client.callTool({
        name: "jev_decide",
        arguments: { state: "My card was declined.", questions: richQuestions },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(content, {
        model: "typesafe/jev-1.14",
        state: "My card was declined.",
        questions: richQuestions,
    });
});

test("rejects invalid question types and criteria before fetching", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("Unexpected fetch for invalid arguments");
    });
    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    t.after(() => client.close());
    for (const question of [
        { type: "unknown", instructions: "Decide" },
        { type: "score", instructions: "Rate", criteria: ["Only one label"] },
        { type: "choice", instructions: "Choose", criteria: ["Not a map"] },
        { type: "noul" },
        { ...QUESTIONS.is_urgent, criteria: { true: 1 } },
        { ...QUESTIONS.is_urgent, criteria: { false: false } },
        { ...QUESTIONS.is_urgent, criteria: ["yes", "no"] },
    ]) {
        const result = await client.callTool({
            name: "jev_decide",
            arguments: { state: "Help", questions: { decision: question } },
        });
        assert.equal(result.isError, true);
    }
    assert.equal(fetchMock.mock.callCount(), 0);
});

test("uses shared gateway error mapping", async (t) => {
    t.mock.method(globalThis, "fetch", async (input) => {
        assert.equal(
            String(input),
            "https://gen.pollinations.ai/alpha/decisions",
        );
        return Response.json(
            { error: { message: "Insufficient balance" } },
            { status: 402 },
        );
    });
    const client = await connectClient({
        versionNegotiation: { mode: "auto" },
    });
    t.after(() => client.close());
    const result = await client.callTool({
        name: "jev_decide",
        arguments: {
            state: "Help",
            questions: { is_urgent: QUESTIONS.is_urgent },
        },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Insufficient balance/);
});
