import { SELF } from "cloudflare:test";
import { describe, expect, test } from "vitest";

describe("enter /.well-known/api-catalog cross-service redirect", () => {
    test("redirects to the gen api-catalog with 308 and no auth", async () => {
        const response = await SELF.fetch(
            "https://enter.pollinations.ai/.well-known/api-catalog",
            { redirect: "manual" },
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(
            "https://gen.pollinations.ai/.well-known/api-catalog",
        );
    });

    test("maps enter.pollinations.dev to gen.pollinations.dev (no self-redirect)", async () => {
        const response = await SELF.fetch(
            "https://enter.pollinations.dev/.well-known/api-catalog",
            { redirect: "manual" },
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(
            "https://gen.pollinations.dev/.well-known/api-catalog",
        );
    });

    test("maps dev.enter to dev.gen (no self-redirect)", async () => {
        const response = await SELF.fetch(
            "https://dev.enter.pollinations.ai/.well-known/api-catalog",
            { redirect: "manual" },
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(
            "https://dev.gen.pollinations.ai/.well-known/api-catalog",
        );
    });
});

describe("enter /api/generate legacy redirect", () => {
    test("sends local hosts to production gen, not back to themselves", async () => {
        const response = await SELF.fetch(
            "http://localhost:3000/api/generate/v1/models?a=1",
            { redirect: "manual" },
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(
            "https://gen.pollinations.ai/v1/models?a=1",
        );
        expect(response.headers.get("Link")).toBe(
            '<https://gen.pollinations.ai>; rel="successor-version"',
        );
    });
});
