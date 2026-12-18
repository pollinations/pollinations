import { describe, expect, it } from "vitest";
import {
    createEgressRateLimiter,
    DEFAULT_USER_AGENT,
    EgressBlockedError,
    guardedEgressFetch,
    validateEgressUrl,
} from "./egress.ts";

describe("validateEgressUrl", () => {
    it("allows standard public HTTP(S) URLs", () => {
        expect(validateEgressUrl("https://example.com/path").hostname).toBe(
            "example.com",
        );
        expect(
            validateEgressUrl("https://api.github.com:443/repos/a/b").hostname,
        ).toBe("api.github.com");
        expect(validateEgressUrl("http://example.org:80/").hostname).toBe(
            "example.org",
        );
    });

    it.each([
        "ftp://example.com/file",
        "file:///etc/passwd",
        "https://user:pass@example.com/",
        "https://example.com:8443/",
        "http://127.0.0.1/",
        "http://10.0.0.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://192.168.1.1/",
        "https://1.1.1.1/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://localhost/",
        "http://sub.localhost/",
        "http://metadata.google.internal/",
        "https://service.internal/",
        "https://printer.local/",
        "https://pollinations.ai/",
        "https://gen.pollinations.ai/v1/models",
        "https://enter.pollinations.ai/api/account/key",
        "https://media.pollinations.ai/",
        "https://gen.pollinations.ai./v1/models",
        "https://gen.pollinations.dev/",
        "https://demo.pollinations.app/",
        "https://mama-barbara.myceli.ai/",
        "https://test.workers.dev/",
    ])("blocks disallowed URL %s", (url) => {
        expect(() => validateEgressUrl(url)).toThrow(EgressBlockedError);
    });
});

describe("guardedEgressFetch", () => {
    it("uses redirect: manual, sets default User-Agent, and strips internal headers", async () => {
        let seenInit: RequestInit | undefined;
        let seenHeaders: Headers | undefined;
        const response = await guardedEgressFetch(
            new Request("https://example.com/data", {
                headers: {
                    "x-pollinations-user-id": "user-1",
                    "cf-connecting-ip": "1.2.3.4",
                },
            }),
            {
                fetchImpl: async (_input, init) => {
                    seenInit = init;
                    seenHeaders = new Headers(init?.headers);
                    return new Response("ok", { status: 200 });
                },
            },
        );

        expect(response.status).toBe(200);
        expect(seenInit?.redirect).toBe("manual");
        expect(seenInit?.signal).toBeDefined();
        expect(seenHeaders?.get("user-agent")).toBe(DEFAULT_USER_AGENT);
        expect(seenHeaders?.has("x-pollinations-user-id")).toBe(false);
        expect(seenHeaders?.has("cf-connecting-ip")).toBe(false);
    });

    it("preserves caller-supplied User-Agent", async () => {
        let seenUa: string | null = null;
        await guardedEgressFetch(
            new Request("https://example.com/", {
                headers: { "user-agent": "custom/1" },
            }),
            {
                fetchImpl: async (_input, init) => {
                    seenUa = new Headers(init?.headers).get("user-agent");
                    return new Response("ok", { status: 200 });
                },
            },
        );
        expect(seenUa).toBe("custom/1");
    });

    it("strips Authorization and Cookie on same-origin and cross-origin redirects", async () => {
        const seen: {
            url: string;
            auth: string | null;
            cookie: string | null;
        }[] = [];
        const response = await guardedEgressFetch(
            new Request("https://example.com/start", {
                headers: {
                    authorization: "Bearer secret-token",
                    cookie: "session=abc",
                },
            }),
            {
                fetchImpl: async (input, init) => {
                    const url = String(input);
                    const headers = new Headers(init?.headers);
                    seen.push({
                        url,
                        auth: headers.get("authorization"),
                        cookie: headers.get("cookie"),
                    });
                    if (url === "https://example.com/start") {
                        return new Response(null, {
                            status: 302,
                            headers: { location: "https://example.com/next" },
                        });
                    }
                    return new Response("done", { status: 200 });
                },
            },
        );

        expect(response.status).toBe(200);
        expect(seen).toEqual([
            {
                url: "https://example.com/start",
                auth: "Bearer secret-token",
                cookie: "session=abc",
            },
            {
                url: "https://example.com/next",
                auth: null,
                cookie: null,
            },
        ]);
    });

    it("blocks redirects to disallowed destinations", async () => {
        const response = await guardedEgressFetch(
            new Request("https://example.com/redirect"),
            {
                fetchImpl: async () =>
                    new Response(null, {
                        status: 302,
                        headers: {
                            location: "https://gen.pollinations.ai/v1/models",
                        },
                    }),
            },
        );
        expect(response.status).toBe(403);
    });

    it("caps redirect hops", async () => {
        const response = await guardedEgressFetch(
            new Request("https://example.com/loop"),
            {
                maxRedirects: 2,
                fetchImpl: async () =>
                    new Response(null, {
                        status: 302,
                        headers: { location: "https://example.com/loop" },
                    }),
            },
        );
        expect(response.status).toBe(502);
    });

    it("enforces the per-window outbound rate limit", async () => {
        let clock = 1000;
        const limiter = createEgressRateLimiter(2, 10_000, () => clock);
        const okFetch = async () => new Response("ok", { status: 200 });

        expect(
            (
                await guardedEgressFetch(new Request("https://example.com/1"), {
                    fetchImpl: okFetch,
                    checkRateLimit: limiter,
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await guardedEgressFetch(new Request("https://example.com/2"), {
                    fetchImpl: okFetch,
                    checkRateLimit: limiter,
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await guardedEgressFetch(new Request("https://example.com/3"), {
                    fetchImpl: okFetch,
                    checkRateLimit: limiter,
                })
            ).status,
        ).toBe(429);

        clock += 10_001;
        expect(
            (
                await guardedEgressFetch(new Request("https://example.com/4"), {
                    fetchImpl: okFetch,
                    checkRateLimit: limiter,
                })
            ).status,
        ).toBe(200);
    });
});
