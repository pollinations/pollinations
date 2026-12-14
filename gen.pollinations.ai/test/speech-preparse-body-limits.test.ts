import {
    createExecutionContext,
    env,
    waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { withInlineGenerationCoordinator } from "./helpers/inline-generation-coordinator.ts";

describe("speech pre-parse bodyLimit", () => {
    it.each(["/v1/audio/speech", "/v1/audio/speech/with-timestamps"])(
        "rejects %s bodies over 51 MiB with 413 before resolveModel or auth",
        async (path) => {
            const body = new Uint8Array(51 * 1024 * 1024 + 1);
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request(`https://gen.pollinations.ai${path}`, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "content-length": String(body.byteLength),
                    },
                    body,
                }),
                withInlineGenerationCoordinator(env),
                ctx,
            );
            await waitOnExecutionContext(ctx);
            expect(response.status).toBe(413);
        },
    );
});
