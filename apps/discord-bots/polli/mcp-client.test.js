import assert from "node:assert/strict";
import test from "node:test";
import { imageUrl, mcpServer, visualRenderers } from "./mcp-client.js";

// A fake gen: records requests and answers each JSON-RPC method.
function fakeGen({ sse = false, isError = false } = {}) {
    const seen = [];
    const fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        seen.push({ url, headers: init.headers, body });
        const reply = (result) => {
            const message = { jsonrpc: "2.0", id: body.id, result };
            return sse
                ? new Response(
                      `event: message\ndata: ${JSON.stringify(message)}\n\n`,
                      {
                          headers: {
                              "content-type": "text/event-stream",
                              "mcp-session-id": "s1",
                          },
                      },
                  )
                : Response.json(message, {
                      headers: { "mcp-session-id": "s1" },
                  });
        };
        if (body.method === "initialize") return reply({});
        if (body.method === "notifications/initialized")
            return new Response(null, { status: 202 });
        return reply({
            isError,
            content: [
                {
                    type: "text",
                    text: isError
                        ? "LaTeX error at 3"
                        : JSON.stringify({
                              url: "https://media.pollinations.ai/abc",
                          }),
                },
            ],
        });
    };
    return { fetch, seen };
}

for (const sse of [false, true]) {
    test(`a visuals tool is called over MCP (${sse ? "event stream" : "json"}) with the key and session`, async () => {
        const { fetch, seen } = fakeGen({ sse });
        const call = mcpServer({
            baseUrl: "https://gen.example/",
            apiKey: "sk_test",
            fetch,
        })("visuals");
        const render = visualRenderers(call);
        assert.equal(
            await render.renderMath({ latex: "x^2", displayMode: true }),
            "https://media.pollinations.ai/abc",
        );
        assert.deepEqual(
            seen.map((s) => s.body.method),
            ["initialize", "notifications/initialized", "tools/call"],
        );
        assert.equal(seen[2].url, "https://gen.example/mcp/visuals");
        assert.equal(seen[2].headers.Authorization, "Bearer sk_test");
        assert.equal(seen[2].headers["Mcp-Session-Id"], "s1");
        assert.deepEqual(seen[2].body.params, {
            name: "renderMath",
            arguments: { latex: "x^2", displayMode: true },
        });
    });
}

test("a tool error and a result without a url both fail the render", async () => {
    const call = mcpServer({
        baseUrl: "https://gen.example",
        apiKey: "k",
        fetch: fakeGen({ isError: true }).fetch,
    })("visuals");
    await assert.rejects(
        visualRenderers(call).renderMath({ latex: "x" }),
        /LaTeX error at 3/,
    );
    assert.throws(
        () => imageUrl([{ type: "text", text: "{}" }]),
        /no image url/,
    );
});

test("a diagram's source is sent as the source argument", async () => {
    const { fetch, seen } = fakeGen();
    const call = mcpServer({ baseUrl: "https://g", apiKey: "k", fetch })(
        "visuals",
    );
    await visualRenderers(call).renderDiagram("flowchart LR\n A-->B");
    assert.deepEqual(seen.at(-1).body.params, {
        name: "renderDiagram",
        arguments: { source: "flowchart LR\n A-->B" },
    });
});
