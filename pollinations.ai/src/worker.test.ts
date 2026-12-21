import { describe, expect, test, vi } from "vitest";
import { ROUTE_META } from "./routeMeta";
import worker from "./worker";

// HTMLRewriter is a Cloudflare runtime global that plain vitest doesn't ship.
// The suites below only assert on response headers and redirects, so a
// pass-through is all the SEO path needs.
Object.assign(globalThis, {
    HTMLRewriter: class {
        on() {
            return this;
        }
        transform(response: Response) {
            return response;
        }
    },
});

describe("hostname redirects", () => {
    test.each([
        ["GET", "https://old.pollinations.ai/", "https://pollinations.ai/"],
        [
            "HEAD",
            "https://old.pollinations.ai/docs?source=old-link",
            "https://pollinations.ai/",
        ],
        [
            "GET",
            "https://playground.pollinations.ai/",
            "https://pollinations.ai/play",
        ],
        [
            "HEAD",
            "https://playground.pollinations.ai/index.html?model=flux",
            "https://pollinations.ai/play",
        ],
        [
            "GET",
            "https://pollinations.myceli.ai/apps?category=image",
            "https://pollinations.ai/apps?category=image",
        ],
        [
            "GET",
            "https://pollinations.myceli.ai/legal/PRIVACY_POLICY.md",
            "https://pollinations.ai/legal/PRIVACY_POLICY.md",
        ],
        [
            "GET",
            "https://www.pollinations.ai/apps?category=image",
            "https://pollinations.ai/apps?category=image",
        ],
    ])("redirects %s %s before route handling", async (method, url, target) => {
        const fetchAsset = vi.fn();
        const response = await worker.fetch(new Request(url, { method }), {
            ASSETS: { fetch: fetchAsset },
        });

        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe(target);
        expect(await response.text()).toBe("");
        expect(fetchAsset).not.toHaveBeenCalled();
    });
});

describe("well-known discovery delegation", () => {
    test.each([
        ["GET", "/.well-known/api-catalog"],
        ["HEAD", "/.well-known/api-catalog"],
        ["GET", "/.well-known/agent-skills/index.json"],
        ["HEAD", "/.well-known/agent-skills/index.json"],
        ["GET", "/.well-known/agent-skills/polli/SKILL.md"],
        ["HEAD", "/.well-known/agent-skills/polli/SKILL.md"],
    ])("redirects %s %s to gen", async (method, path) => {
        const fetchAsset = vi.fn();
        const response = await worker.fetch(
            new Request(`https://pollinations.ai${path}`, { method }),
            { ASSETS: { fetch: fetchAsset } },
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(
            `https://gen.pollinations.ai${path}`,
        );
        expect(fetchAsset).not.toHaveBeenCalled();
    });

    test("keeps staging on staging.gen", async () => {
        const fetchAsset = vi.fn();
        const response = await worker.fetch(
            new Request(
                "https://staging.pollinations.ai/.well-known/api-catalog",
            ),
            { ASSETS: { fetch: fetchAsset } },
        );

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(
            "https://staging.gen.pollinations.ai/.well-known/api-catalog",
        );
        expect(fetchAsset).not.toHaveBeenCalled();
    });

    test("leaves other methods to the asset layer", async () => {
        const fetchAsset = vi.fn(async () => new Response("", { status: 405 }));
        const response = await worker.fetch(
            new Request("https://pollinations.ai/.well-known/api-catalog", {
                method: "POST",
            }),
            { ASSETS: { fetch: fetchAsset } },
        );

        expect(response.status).toBe(405);
        expect(fetchAsset).toHaveBeenCalledOnce();
    });
});

test("legal files on the canonical host pass through unchanged", async () => {
    const file = new Response("# Privacy", {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
    });
    const response = await worker.fetch(
        new Request("https://pollinations.ai/legal/PRIVACY_POLICY.md"),
        { ASSETS: { fetch: async () => file } },
    );
    expect(response).toBe(file);
});

describe("legacy image links", () => {
    test.each([
        [
            "GET",
            "/p/a%20red%20apple?width=512&seed=3",
            "https://image.pollinations.ai/prompt/a%20red%20apple?width=512&seed=3",
        ],
        ["HEAD", "/prompt/cat", "https://image.pollinations.ai/prompt/cat"],
    ])("redirects %s %s to the image API", async (method, path, target) => {
        const fetchAsset = vi.fn();
        const response = await worker.fetch(
            new Request(`https://pollinations.ai${path}`, { method }),
            { ASSETS: { fetch: fetchAsset } },
        );

        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe(target);
        expect(fetchAsset).not.toHaveBeenCalled();
    });

    test.each([["/p"], ["/p/"], ["/play"], ["/prompts/cat"]])(
        "leaves %s to the site",
        async (path) => {
            const fetchAsset = vi.fn(
                async () =>
                    new Response("", {
                        headers: { "content-type": "image/png" },
                    }),
            );
            await worker.fetch(new Request(`https://pollinations.ai${path}`), {
                ASSETS: { fetch: fetchAsset },
            });

            expect(fetchAsset).toHaveBeenCalled();
        },
    );
});

describe("documentation entry redirect", () => {
    test.each([
        ["GET", "/docs"],
        ["GET", "/docs/"],
        ["GET", "/docs?source=old-link"],
        ["HEAD", "/docs"],
        ["HEAD", "/docs/"],
    ])("redirects %s %s without fetching assets", async (method, path) => {
        const fetchAsset = vi.fn();
        const response = await worker.fetch(
            new Request(`https://pollinations.ai${path}`, { method }),
            { ASSETS: { fetch: fetchAsset } },
        );

        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe(
            "https://gen.pollinations.ai/docs",
        );
        expect(await response.text()).toBe("");
        expect(fetchAsset).not.toHaveBeenCalled();
    });

    test.each([
        ["GET", "/missing"],
        ["GET", "/docs/missing"],
        ["GET", "/docs-other"],
        ["POST", "/docs"],
    ])("leaves %s %s to normal asset handling", async (method, path) => {
        const assetResponse = new Response("Not found", { status: 404 });
        const fetchAsset = vi.fn().mockResolvedValue(assetResponse);
        const request = new Request(`https://pollinations.ai${path}`, {
            method,
        });
        const response = await worker.fetch(request, {
            ASSETS: { fetch: fetchAsset },
        });

        expect(fetchAsset).toHaveBeenCalledWith(request);
        expect(response).toBe(assetResponse);
        expect(response.headers.has("Location")).toBe(false);
    });
});

const htmlAsset = () =>
    new Response("<!doctype html><html><head><title></title></head></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
    });

describe("page shell fallback", () => {
    test.each(["GET", "HEAD"])(
        "passes through the prebuilt 404 in one asset lookup for %s",
        async (method) => {
            const missing = new Response(
                method === "HEAD" ? null : "branded missing page",
                {
                    status: 404,
                    headers: { "content-type": "text/html" },
                },
            );
            const fetchAsset = vi.fn().mockResolvedValue(missing);
            const request = new Request(
                "https://pollinations.ai/no-such-page",
                { method },
            );
            const response = await worker.fetch(request, {
                ASSETS: { fetch: fetchAsset },
            });
            expect(response).toBe(missing);
            expect(fetchAsset).toHaveBeenCalledExactlyOnceWith(request);
        },
    );

    test.each([
        ["/apps", 200, false],
        ["/Play/", 200, false],
        ["/subprocessors", 200, false],
        ["/missing", 404, false],
        ["/apps", 304, true],
        ["/Play/", 304, true],
        ["/subprocessors", 304, true],
        ["/missing", 404, true],
    ] as const)(
        "serves %s with status %s after an asset miss",
        async (path, status, conditional) => {
            const response = await worker.fetch(
                new Request(`https://pollinations.ai${path}`, {
                    headers: conditional
                        ? { "If-None-Match": '"cached-homepage"' }
                        : {},
                }),
                {
                    ASSETS: {
                        fetch: async (request) => {
                            if (new URL(request.url).pathname !== "/")
                                return new Response(
                                    "<!doctype html><title>Page not found</title>",
                                    {
                                        status: 404,
                                        headers: {
                                            "content-type": "text/html",
                                        },
                                    },
                                );
                            if (request.headers.has("If-None-Match"))
                                return new Response(null, { status: 304 });
                            return htmlAsset();
                        },
                    },
                },
            );

            expect(response.status).toBe(status);
            if (status === 304) {
                expect(await response.text()).toBe("");
                return;
            }
            expect(response.headers.get("content-type")).toContain("text/html");
            expect(await response.text()).toContain("<!doctype html>");
        },
    );
});

describe("agent discovery", () => {
    test("adds links when the asset response has immutable headers", async () => {
        const asset = await fetch("data:text/html,%3Chtml%3Eok%3C%2Fhtml%3E");
        expect(() => asset.headers.set("Link", "test")).toThrow();

        const response = await worker.fetch(
            new Request("https://pollinations.ai/"),
            { ASSETS: { fetch: async () => asset } },
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("Link")).toContain("service-desc");
    });

    test.each(["/", "/apps", "/community", "/play"])(
        "advertises the machine-readable surface on %s",
        async (path) => {
            const response = await worker.fetch(
                new Request(`https://pollinations.ai${path}`),
                { ASSETS: { fetch: async () => htmlAsset() } },
            );

            const link = response.headers.get("Link") ?? "";
            expect(link).toContain(
                '<https://gen.pollinations.ai/openapi.json>; rel="service-desc"',
            );
            expect(link).toContain(
                '<https://gen.pollinations.ai/docs/llm.txt>; rel="service-doc"',
            );
            expect(link).toContain(
                '<https://gen.pollinations.ai/.well-known/api-catalog>; rel="api-catalog"',
            );
            expect(link).toContain(
                '<https://gen.pollinations.ai/.well-known/ai-catalog.json>; rel="describedby"',
            );
        },
    );

    test("keeps the header off assets and unknown routes", async () => {
        const png = new Response("", {
            headers: { "content-type": "image/png" },
        });
        const asset = await worker.fetch(
            new Request("https://pollinations.ai/art/star.png"),
            { ASSETS: { fetch: async () => png } },
        );
        expect(asset.headers.has("Link")).toBe(false);

        const missing = await worker.fetch(
            new Request("https://pollinations.ai/not-a-page"),
            { ASSETS: { fetch: async () => htmlAsset() } },
        );
        expect(missing.status).toBe(404);
        expect(missing.headers.has("Link")).toBe(false);
    });
});

describe("markdown for agents", () => {
    test.each(["text/markdown", "text/markdown;q=0.5", "Text/Markdown; q=1"])(
        "serves the homepage for %s",
        async (accept) => {
            const response = await worker.fetch(
                new Request("https://pollinations.ai/", {
                    headers: { accept },
                }),
                { ASSETS: { fetch: async () => htmlAsset() } },
            );

            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe(
                "text/markdown; charset=utf-8",
            );
            expect(response.headers.get("Vary")).toBe("Accept");
            expect(response.headers.get("Link")).toContain("service-desc");

            const body = await response.text();
            expect(body).toContain(`# ${ROUTE_META["/"].title}`);
            expect(body).toContain(ROUTE_META["/"].description);
            expect(body).not.toContain("<html");
        },
    );

    test.each([
        "text/markdown;q=0",
        "text/markdown;q=0.000, */*;q=1",
        "text/markdown-other",
        "text/html",
    ])("keeps HTML when Markdown is not accepted: %s", async (accept) => {
        const response = await worker.fetch(
            new Request("https://pollinations.ai/", { headers: { accept } }),
            { ASSETS: { fetch: async () => htmlAsset() } },
        );
        expect(response.headers.get("content-type")).toContain("text/html");
    });

    test.each([
        ["GET", undefined, "Accept"],
        ["HEAD", "Accept-Encoding", "Accept-Encoding, Accept"],
        ["GET", "Accept-Encoding, aCcEpT", "Accept-Encoding, aCcEpT"],
        ["HEAD", "*", "*"],
    ] as const)(
        "preserves homepage content negotiation on %s revalidation (Vary: %s)",
        async (method, vary, expectedVary) => {
            const etag = '"cached-homepage"';
            const response = await worker.fetch(
                new Request("https://pollinations.ai/", {
                    method,
                    headers: { accept: "text/html", "If-None-Match": etag },
                }),
                {
                    ASSETS: {
                        fetch: async () =>
                            new Response(null, {
                                status: 304,
                                headers: {
                                    ETag: etag,
                                    ...(vary ? { Vary: vary } : {}),
                                },
                            }),
                    },
                },
            );

            expect(response.status).toBe(304);
            expect(response.headers.get("ETag")).toBe(etag);
            expect(response.headers.get("Vary")).toBe(expectedVary);
            expect(await response.text()).toBe("");
        },
    );

    test.each(["/apps", "/community", "/play", "/terms"])(
        "keeps the complete HTML for %s",
        async (path) => {
            const response = await worker.fetch(
                new Request(`https://pollinations.ai${path}`, {
                    headers: { accept: "text/markdown" },
                }),
                { ASSETS: { fetch: async () => htmlAsset() } },
            );
            expect(response.headers.get("content-type")).toContain("text/html");
        },
    );

    test("HEAD returns the Markdown headers without a body", async () => {
        const response = await worker.fetch(
            new Request("https://pollinations.ai/", {
                method: "HEAD",
                headers: { accept: "text/markdown" },
            }),
            { ASSETS: { fetch: vi.fn() } },
        );
        expect(response.headers.get("content-type")).toContain("text/markdown");
        expect(await response.text()).toBe("");
    });

    test("keeps HTML as the default without the markdown accept header", async () => {
        const response = await worker.fetch(
            new Request("https://pollinations.ai/"),
            {
                ASSETS: { fetch: async () => htmlAsset() },
            },
        );

        expect(response.headers.get("content-type")).toContain("text/html");
        expect(response.headers.get("Vary")).toBe("Accept");
    });

    test("leaves assets on their own content type", async () => {
        const png = new Response("", {
            headers: { "content-type": "image/png" },
        });
        const response = await worker.fetch(
            new Request("https://pollinations.ai/art/star.png", {
                headers: { accept: "text/markdown" },
            }),
            { ASSETS: { fetch: async () => png } },
        );

        expect(response.headers.get("content-type")).toBe("image/png");
    });

    test("leaves unknown routes on the HTML 404", async () => {
        const response = await worker.fetch(
            new Request("https://pollinations.ai/not-a-page", {
                headers: { accept: "text/markdown" },
            }),
            { ASSETS: { fetch: async () => htmlAsset() } },
        );

        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toContain("text/html");
    });
});
