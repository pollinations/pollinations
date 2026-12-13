import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import type { Logger } from "@logtape/logtape";
import { createTestApiKey } from "@shared/test/fixtures/index.ts";
import { validator } from "@shared/middleware/validator.ts";
import { CreateChatCompletionRequestSchema } from "@shared/schemas/openai.ts";
import { Hono } from "hono";
import type { RequestIdVariables } from "hono/request-id";
import { describe, expect, it } from "vitest";
import type { LoggerVariables } from "@/middleware/logger.ts";
import { textCache } from "@/middleware/text-cache.ts";

// The cache lookup runs before the route's auth middleware, so its key must
// carry the caller's identity: a keyed generation is replayed only to the
// key that paid for it, while anonymous callers keep the shared public cache.

const testLog = {
    getChild: () => testLog,
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as Logger;

type TestEnv = {
    Bindings: CloudflareBindings;
    Variables: LoggerVariables & RequestIdVariables;
};

function createApp() {
    let originHits = 0;
    const app = new Hono<TestEnv>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            c.set("requestId", "test-request");
            await next();
        })
        .post(
            "/v1/chat/completions",
            validator("json", CreateChatCompletionRequestSchema),
            textCache,
            async () => {
                originHits += 1;
                return new Response(JSON.stringify({ originHits }), {
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                    },
                });
            },
        );
    return {
        app,
        get originHits() {
            return originHits;
        },
    };
}

async function post(
    app: Hono<TestEnv>,
    init: RequestInit,
): Promise<{ response: Response; wait: () => Promise<void> }> {
    const ctx = createExecutionContext();
    const response = await app.fetch(
        new Request("https://gen.pollinations.ai/v1/chat/completions", init),
        env,
        ctx,
    );
    return { response, wait: () => waitOnExecutionContext(ctx) };
}

function chatBody() {
    return {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "openai-fast",
            messages: [{ role: "user", content: "say only: ok" }],
        }),
    };
}

describe("pre-auth text cache caller partition", () => {
    it("replays a keyed generation only to the key that paid for it", async () => {
        const harness = createApp();
        const { app } = harness;
        const { key } = await createTestApiKey();

        // The keyed request generates and caches its answer.
        const keyed = await post(app, {
            ...chatBody(),
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${key}`,
            },
        });
        expect(keyed.response.headers.get("X-Cache")).toBe("MISS");
        expect(await keyed.response.json()).toMatchObject({ originHits: 1 });
        await keyed.wait();

        // A keyless, byte-identical replay must not serve that entry: it
        // reaches the origin again instead of the cached paid generation.
        const keyless = await post(app, chatBody());
        expect(keyless.response.headers.get("X-Cache")).toBe("MISS");
        expect(await keyless.response.json()).toMatchObject({ originHits: 2 });
        await keyless.wait();
        expect(harness.originHits).toBe(2);
    });

    it("repeats by the same key still hit the cache", async () => {
        const harness = createApp();
        const { app } = harness;
        const { key } = await createTestApiKey();
        const init = {
            ...chatBody(),
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${key}`,
            },
        };

        const first = await post(app, init);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");
        expect(await first.response.json()).toMatchObject({ originHits: 1 });
        await first.wait();

        const second = await post(app, init);
        expect(second.response.headers.get("X-Cache")).toBe("HIT");
        expect(await second.response.json()).toMatchObject({ originHits: 1 });
        await second.wait();
        expect(harness.originHits).toBe(1);

        // A cached keyed answer is marked private to the caller.
        expect(second.response.headers.get("Cache-Control")).toBe(
            "private, no-store",
        );
    });

    it("keeps the anonymous cache shared for keyless callers", async () => {
        const harness = createApp();
        const { app } = harness;
        const init = chatBody();

        const first = await post(app, init);
        expect(first.response.headers.get("X-Cache")).toBe("MISS");
        expect(first.response.headers.get("Cache-Control")).not.toBe(
            "private, no-store",
        );
        expect(await first.response.text()).toBe(JSON.stringify({ originHits: 1 }));
        await first.wait();

        const second = await post(app, init);
        expect(second.response.headers.get("X-Cache")).toBe("HIT");
        expect(harness.originHits).toBe(1);
        await second.wait();
    });
});
