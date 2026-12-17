const assert = require("node:assert/strict");
const test = require("node:test");
const { keepalive } = require("./keepalive-screenshots.js");

test("refreshes each unique screenshot with a cache-busting GET", async () => {
    const requests = [];
    const responses = [];
    const apps = [
        { screenshotUrl: "https://media.pollinations.ai/one" },
        { screenshotUrl: "https://media.pollinations.ai/one" },
        { screenshotUrl: "https://media.pollinations.ai/two" },
        { screenshotUrl: null },
    ];

    const count = await keepalive(
        apps,
        async (url, options) => {
            requests.push({ url: url.href, options });
            const response = new Response("image", { status: 200 });
            responses.push(response);
            return response;
        },
        "weekly-run",
    );

    assert.equal(count, 2);
    assert.deepEqual(requests.map(({ url }) => url).sort(), [
        "https://media.pollinations.ai/one?keepalive=weekly-run",
        "https://media.pollinations.ai/two?keepalive=weekly-run",
    ]);
    for (const { options } of requests) {
        assert.equal(options.cache, "no-store");
        assert.equal(options.headers["Cache-Control"], "no-cache");
    }
    assert.ok(responses.every((response) => response.bodyUsed));
});

test("reports every unavailable screenshot", async () => {
    const apps = [
        { screenshotUrl: "https://media.pollinations.ai/missing" },
        { screenshotUrl: "https://media.pollinations.ai/broken" },
    ];

    await assert.rejects(
        keepalive(apps, async (url) => {
            if (url.pathname === "/missing") {
                return new Response("not found", { status: 404 });
            }
            throw new Error("connection failed");
        }),
        /Failed to refresh 2 of 2 screenshot\(s\)/,
    );
});

test("passes an AbortSignal timeout and cancels oversized or error streams", async () => {
    let seenSignal;
    let hugeChunks = 0;
    let hugeCancelled = false;
    let errCancelled = false;

    await assert.rejects(
        keepalive(
            [
                { screenshotUrl: "https://media.pollinations.ai/huge" },
                { screenshotUrl: "https://media.pollinations.ai/err" },
            ],
            async (url, options) => {
                seenSignal = options.signal;
                if (url.pathname === "/huge") {
                    const stream = new ReadableStream({
                        pull(controller) {
                            if (hugeChunks >= 20) {
                                controller.close();
                                return;
                            }
                            hugeChunks++;
                            controller.enqueue(new Uint8Array(1024));
                        },
                        cancel() {
                            hugeCancelled = true;
                        },
                    });
                    return new Response(stream, { status: 200 });
                }
                const errStream = new ReadableStream({
                    pull(controller) {
                        controller.enqueue(new Uint8Array(256));
                    },
                    cancel() {
                        errCancelled = true;
                    },
                });
                return new Response(errStream, { status: 502 });
            },
            "test-run",
            { maxBytes: 4096 },
        ),
        /Response exceeded 4096 bytes/,
    );

    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(hugeCancelled, true);
    assert.ok(hugeChunks <= 6);
    assert.equal(errCancelled, true);
});
