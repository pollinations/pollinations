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

    it("formats FastAPI validation detail as readable field messages", async () => {
        const body = JSON.stringify({
            detail: [
                {
                    type: "greater_than_equal",
                    loc: ["body", "width"],
                    msg: "Input should be greater than or equal to 256",
                    input: 240,
                },
                {
                    type: "int_parsing",
                    loc: ["body", "height"],
                    msg: "Input should be a valid integer",
                },
            ],
        });
        const error = await ensureUpstreamOk(
            new Response(body, { status: 400 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error.message).toBe(
            "width: Input should be greater than or equal to 256; height: Input should be a valid integer",
        );
        expect(error.responseBody).toBe(body);
    });

    it("uses a FastAPI detail string as is", async () => {
        const error = await ensureUpstreamOk(
            new Response(JSON.stringify({ detail: "Image not found" }), {
                status: 404,
            }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error.message).toBe("Image not found");
    });

    it("keeps existing message fields ahead of FastAPI detail", async () => {
        const error = await ensureUpstreamOk(
            new Response(
                JSON.stringify({
                    error: { message: "existing message" },
                    detail: "fallback detail",
                }),
                { status: 400 },
            ),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error.message).toBe("existing message");
    });

    it("ignores empty FastAPI detail", async () => {
        const body = JSON.stringify({ detail: [] });
        const error = await ensureUpstreamOk(
            new Response(body, { status: 400 }),
            "https://provider.test/error",
        ).catch((error) => error);
        expect(error.message).toBe(body);
    });
});
