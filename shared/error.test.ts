import { describe, expect, it } from "vitest";
import { ensureUpstreamOk } from "./error.ts";

describe("ensureUpstreamOk error bodies", () => {
    it("bounds an oversized upstream error body", async () => {
        const error = await ensureUpstreamOk(
            new Response("x".repeat(70_000), { status: 502 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 502,
            responseBody: undefined,
        });
    });

    it.each([
        [
            '{"detail":[{"type":"greater_than_equal","loc":["body","width"],"msg":"Input should be greater than or equal to 256"}]}',
            "width: Input should be greater than or equal to 256",
        ],
        [
            '{"detail":[{"loc":["body","width"],"msg":"too small"},{"loc":["body","height"],"msg":"too small"}]}',
            "width: too small; height: too small",
        ],
        [
            '{"detail":[{"loc":["body","body","width"],"msg":"invalid"}]}',
            "body.width: invalid",
        ],
        ['{"detail":"prompt is too long"}', "prompt is too long"],
    ])("reads a FastAPI detail body as the message", async (body, message) => {
        const error = await ensureUpstreamOk(
            new Response(body, { status: 422 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({ message, responseBody: body });
    });

    it("keeps a small upstream error body", async () => {
        const error = await ensureUpstreamOk(
            new Response("upstream detail", { status: 502 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error).toMatchObject({
            status: 502,
            upstreamStatus: 502,
            responseBody: "upstream detail",
        });
    });
});
