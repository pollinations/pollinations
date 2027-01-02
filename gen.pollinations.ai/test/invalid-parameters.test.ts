import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { test } from "@shared/test/fixtures/index.ts";
import {
    createFetchMock,
    teardownFetchMock,
} from "@shared/test/mocks/fetch.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { afterEach, expect } from "vitest";
import worker from "../src/index.ts";

afterEach(teardownFetchMock);

// A value rejected by the image parameter schema must name its field, not only
// "Invalid input: expected number, received NaN".
test("names the field in an invalid image generation parameter", async ({
    apiKey,
}) => {
    const mocks = createFetchMock({ tinybird: createMockTinybird() });
    await mocks.enable("tinybird");

    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request("https://gen.pollinations.ai/v1/images/generations", {
            method: "POST",
            headers: {
                authorization: `Bearer ${apiKey}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                prompt: "a red apple",
                model: "flux",
                size: "256x256",
                duration: "abc",
            }),
        }),
        env,
        ctx,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
        error: {
            message: expect.stringMatching(/^Invalid parameters: duration: /),
        },
    });
    await waitOnExecutionContext(ctx);
});
