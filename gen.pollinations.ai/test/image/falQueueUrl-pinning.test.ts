import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";
import { callHappyWanFalAPI } from "../../src/image/models/happyWanVideoModel.ts";
import type { ImageParams } from "../../src/image/params.ts";
import { assertFalQueueUrl } from "../../src/image/utils/falQueueUrl.ts";

// Issue 339: happyWan/minimaxH3/krea poll provider-returned fal queue URLs
// with Authorization: Key $FAL_KEY — unpinned and redirect-following. A
// compromised upstream response can aim the credentialed request at any
// host. The fix pins queue URLs to *.fal.run, follows no redirects, and
// bounds each request.

const FAL_QUEUE_SUBMIT =
    /^https:\/\/queue\.fal\.run\/alibaba\/happy-wan\/(prime\/)?text-to-video$/;
const ATTACKER_STATUS = "https://attacker.example/fal/status";
const ON_ORIGIN_STATUS = "https://queue.fal.run/statuses/happywan-1";
const ON_ORIGIN_RESPONSE = "https://queue.fal.run/responses/happywan-1";
const VIDEO_URL = "https://v3.fal.media/happywan-output.mp4";

interface RecordedRequest {
    url: string;
    authorization: string | null;
    redirect: RequestRedirect | undefined;
}

const baseParams: ImageParams = {
    model: "alibaba/happywan",
    width: 1280,
    height: 720,
    dimensionsExplicit: false,
    seed: 42,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
    reasoning: "balanced",
    duration: 5,
};

function mockFalQueueFetch(
    requests: RecordedRequest[],
    options: { statusUrl: string },
) {
    vi.spyOn(globalThis, "fetch").mockImplementation(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const href = typeof input === "string" ? input : input.toString();
            const headers = new Headers(init?.headers);
            requests.push({
                url: href,
                authorization: headers.get("Authorization"),
                redirect: init?.redirect,
            });
            if (FAL_QUEUE_SUBMIT.test(href)) {
                return Response.json({
                    status_url: options.statusUrl,
                    response_url: ON_ORIGIN_RESPONSE,
                });
            }
            if (href === options.statusUrl) {
                return Response.json({ status: "IN_PROGRESS" });
            }
            if (href === ON_ORIGIN_RESPONSE) {
                return new Response(
                    JSON.stringify({
                        duration: 5,
                        video: { url: VIDEO_URL },
                    }),
                    {
                        status: 200,
                        headers: { "x-fal-billable-units": "1" },
                    },
                );
            }
            if (href.startsWith("https://api.fal.ai/v1/models/pricing")) {
                return Response.json({
                    prices: [
                        {
                            endpoint_id: "alibaba/happy-wan/text-to-video",
                            unit_price: 0.05,
                            currency: "USD",
                            unit: "seconds",
                        },
                    ],
                });
            }
            if (href === VIDEO_URL) {
                return new Response(new Uint8Array([0, 0, 0, 24]), {
                    status: 200,
                    headers: {
                        "Content-Type": "video/mp4",
                        "Content-Length": "4",
                    },
                });
            }
            return new Response("not found", { status: 404 });
        },
    );
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("falQueueUrl pinning helper", () => {
    it("accepts https queue.fal.run URLs", () => {
        expect(() =>
            assertFalQueueUrl("https://queue.fal.run/x", "test"),
        ).not.toThrow();
    });
    it("accepts https *.fal.run subdomains", () => {
        expect(() =>
            assertFalQueueUrl("https://queue.eu.fal.run/x", "test"),
        ).not.toThrow();
    });
    it.each([
        "http://queue.fal.run/x",
        "https://attacker.example/status",
        "https://evil.fal.run.evil.com/x",
        "https://user:pass@queue.fal.run/x",
        "not-a-url",
    ])("rejects %s", (url) => {
        expect(() => assertFalQueueUrl(url, "test")).toThrow(
            /outside \*\.fal\.run/,
        );
    });
});

describe("callHappyWanFalAPI queue URL pinning", () => {
    it("never sends FAL_KEY to an off-origin status URL (fail closed)", async () => {
        syncImageEnv({ FAL_KEY: "fal-key-secret-test" } as CloudflareBindings, [
            "FAL_KEY",
        ]);
        const requests: RecordedRequest[] = [];
        mockFalQueueFetch(requests, { statusUrl: ATTACKER_STATUS });

        await expect(
            callHappyWanFalAPI("a cat surfing", baseParams, "standard"),
        ).rejects.toThrow(/outside \*\.fal\.run/);

        const attackerHits = requests.filter(
            (r) => new URL(r.url).hostname === "attacker.example",
        );
        expect(attackerHits).toHaveLength(0);
    });

    it("pins credentialed queue fetches with redirect manual", async () => {
        syncImageEnv({ FAL_KEY: "fal-key-secret-test" } as CloudflareBindings, [
            "FAL_KEY",
        ]);
        const requests: RecordedRequest[] = [];
        let polls = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
                const href =
                    typeof input === "string" ? input : input.toString();
                const headers = new Headers(init?.headers);
                if (href.startsWith("https://api.fal.ai/v1/models/pricing")) {
                    return Response.json({
                        prices: [
                            {
                                endpoint_id: "alibaba/happy-wan/text-to-video",
                                unit_price: 0.05,
                                currency: "USD",
                                unit: "seconds",
                            },
                        ],
                    });
                }
                if (FAL_QUEUE_SUBMIT.test(href)) {
                    requests.push({
                        url: href,
                        authorization: headers.get("Authorization"),
                        redirect: init?.redirect,
                    });
                    return Response.json({
                        status_url: ON_ORIGIN_STATUS,
                        response_url: ON_ORIGIN_RESPONSE,
                    });
                }
                if (href === ON_ORIGIN_STATUS) {
                    requests.push({
                        url: href,
                        authorization: headers.get("Authorization"),
                        redirect: init?.redirect,
                    });
                    polls += 1;
                    return Response.json({
                        status: polls > 1 ? "COMPLETED" : "IN_PROGRESS",
                    });
                }
                if (href === ON_ORIGIN_RESPONSE) {
                    requests.push({
                        url: href,
                        authorization: headers.get("Authorization"),
                        redirect: init?.redirect,
                    });
                    return new Response(
                        JSON.stringify({
                            duration: 5,
                            video: { url: VIDEO_URL },
                        }),
                        {
                            status: 200,
                            headers: { "x-fal-billable-units": "1" },
                        },
                    );
                }
                if (href === VIDEO_URL) {
                    return new Response(new Uint8Array([0, 0, 0, 24]), {
                        status: 200,
                        headers: {
                            "Content-Type": "video/mp4",
                            "Content-Length": "4",
                        },
                    });
                }
                return new Response("not found", { status: 404 });
            },
        );

        const result = await callHappyWanFalAPI(
            "a cat surfing",
            baseParams,
            "standard",
        );
        expect(result.stream).toBeDefined();

        // The submission POST keeps fetch defaults (platform-constructed URL);
        // only the provider-returned status/result fetches are pinned.
        const pinned = requests.filter(
            (r) =>
                r.authorization === "Key fal-key-secret-test" &&
                (r.url === ON_ORIGIN_STATUS || r.url === ON_ORIGIN_RESPONSE),
        );
        expect(pinned.length).toBeGreaterThanOrEqual(2);
        for (const r of pinned) {
            expect(r.redirect).toBe("manual");
        }
    });
});
