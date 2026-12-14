import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Logger } from "@logtape/logtape";
import { ValidationError } from "@shared/http/validation-error.ts";
import { validator } from "@shared/middleware/validator.ts";
import {
    CreateImageEditRequestSchema,
    CreateImageRequestSchema,
} from "@shared/schemas/openai.ts";
import { createTestR2Bucket } from "@shared/test/mocks/r2.ts";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { describe, expect, it } from "vitest";
import type { Env } from "@/env.ts";
import {
    hashGenerationCacheIdentity,
    normalizedJsonBody,
    prepareGenerationRequest,
} from "@/middleware/generation-cache.ts";
import { imageCache } from "@/middleware/media-cache.ts";
import { generateCacheKey } from "@/utils/media-cache.ts";
import { MediaUpload } from "../../media.pollinations.ai/src/media-upload.ts";
import { ingestInputs } from "../src/middleware/multipart-inputs.ts";
import {
    formatOpenAIImageResponse,
    prepareOpenAIImageEdit,
    prepareOpenAIImageEditReplay,
    prepareOpenAIImageGeneration,
} from "../src/routes/images.ts";

const testLog = {
    getChild: () => testLog,
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as Logger;

// Media stores multipart files for the edits route before it parses the form.
function ingestAs(maxFileSize = 1024) {
    return [
        createMiddleware<Env>(async (c, next) => {
            const id = c.req.header("x-test-user") ?? "user_a";
            c.set("auth", {
                requireUser: () => ({ id }),
            } as unknown as Env["Variables"]["auth"]);
            await next();
        }),
        ingestInputs({
            fileFields: ["image", "image[]"],
            jsonFields: ["image", "image_url"],
            maxFiles: 16,
            maxFileSize,
        }),
    ] as const;
}

function generationIdentityApp() {
    return new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("model", {
                requested: "flux",
                resolved: "flux",
                definition: {} as Env["Variables"]["model"]["definition"],
            });
            await next();
        })
        .post(
            "/v1/images/generations",
            validator("json", CreateImageRequestSchema),
            prepareOpenAIImageGeneration,
            (c) =>
                c.json({
                    body: c.var.generationRequestBody,
                    identity: c.var.generationCacheBody,
                    input: c.req.valid("json" as never),
                }),
        );
}

describe("OpenAI image cache", () => {
    it("preserves provider-only billing when wrapping a fallback image in JSON", async () => {
        const model = "openai/gpt-image-2.6-flare";
        const receipt = {
            "x-usage-provider-billable-units": "0.0248",
            "x-usage-provider-unit-cost": "1",
            "x-model-used": `${model}:fal`,
        };
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("model", {
                    requested: model,
                    resolved: model,
                    definition: {} as never,
                });
                c.req.addValidatedData("json", {
                    prompt: "a circle",
                    response_format: "b64_json",
                });
                await next();
            })
            .post(
                "/v1/images/generations",
                formatOpenAIImageResponse,
                () =>
                    new Response("image", {
                        headers: { "content-type": "image/png", ...receipt },
                    }),
            );
        const response = await app.request("/v1/images/generations", {
            method: "POST",
        });
        expect(response.status).toBe(200);
        for (const [name, value] of Object.entries(receipt))
            expect(response.headers.get(name)).toBe(value);
        expect(response.headers.has("x-usage-completion-image-tokens")).toBe(
            false,
        );
    });
    function b64App(
        prompt: string,
        image: () => Response,
        tracked: Response[] = [],
    ) {
        return new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("track", {
                    overrideResponseTracking: (r: Response) => tracked.push(r),
                } as never);
                c.set("model", {
                    requested: "flux",
                    resolved: "flux",
                    definition: {} as never,
                });
                c.req.addValidatedData("json", {
                    prompt,
                    response_format: "b64_json",
                });
                await next();
            })
            .post("/v1/images/generations", formatOpenAIImageResponse, image);
    }

    it.each([0, 1, 2, 3, 4, 1000, 1001])(
        "streams a %i-byte image as the same b64_json JSON",
        async (size) => {
            const bytes = Uint8Array.from({ length: size }, (_, i) => i * 7);
            // Uneven chunks put 3-byte group boundaries mid-chunk.
            const chunks = [1, 2, 5, 7, 11];
            const prompt = 'a "quoted" prompt \\ with ünïcode';
            const app = b64App(
                prompt,
                () =>
                    new Response(
                        new ReadableStream({
                            start(controller) {
                                let offset = 0;
                                for (let i = 0; offset < size; i++) {
                                    const end =
                                        offset + chunks[i % chunks.length];
                                    controller.enqueue(
                                        bytes.slice(offset, end),
                                    );
                                    offset = end;
                                }
                                controller.close();
                            },
                        }),
                        { headers: { "content-type": "image/jpeg" } },
                    ),
            );
            const response = await app.request("/v1/images/generations", {
                method: "POST",
            });
            expect(response.headers.get("content-type")).toBe(
                "application/json",
            );
            const text = await response.text();
            const parsed = JSON.parse(text);
            expect(text).toBe(
                JSON.stringify({
                    created: parsed.created,
                    data: [
                        {
                            b64_json: Buffer.from(bytes).toString("base64"),
                            media_type: "image/jpeg",
                            revised_prompt: prompt,
                        },
                    ],
                    usage: parsed.usage,
                }),
            );
        },
    );

    it("starts sending b64_json before the whole image has arrived", async () => {
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const tracked: Response[] = [];
        const app = b64App(
            "a circle",
            () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        start(controller) {
                            source = controller;
                            controller.enqueue(new Uint8Array([1, 2, 3]));
                        },
                    }),
                    { headers: { "content-type": "image/png" } },
                ),
            tracked,
        );
        // A buffering formatter would wait here for an image that never ends.
        const response = await app.request("/v1/images/generations", {
            method: "POST",
        });
        const reader = (
            response.body as ReadableStream<Uint8Array>
        ).getReader();
        const decoder = new TextDecoder();
        let text = "";
        while (!text.includes("AQID"))
            text += decoder.decode((await reader.read()).value);
        source.enqueue(new Uint8Array([4]));
        source.close();
        for (let r = await reader.read(); !r.done; r = await reader.read())
            text += decoder.decode(r.value);
        expect(JSON.parse(text).data[0].b64_json).toBe("AQIDBA==");
        // Tracking gets the image headers without a body to clone.
        expect(tracked).toHaveLength(1);
        expect(tracked[0].body).toBeNull();
        expect(tracked[0].headers.get("content-type")).toBe("image/png");
    });

    it.each(["json", "multipart"])(
        "rejects an invalid %s edit response format",
        async (encoding) => {
            const app = new Hono<Env>().post(
                "/v1/images/edits",
                prepareOpenAIImageEdit,
                () => new Response("unexpected"),
            );
            const input = {
                prompt: "edit",
                image: "https://example.com/image.png",
                response_format: "invalid",
            };
            const form = new FormData();
            for (const [name, value] of Object.entries(input))
                form.set(name, value);
            const response = await app.fetch(
                new Request("https://gen.pollinations.ai/v1/images/edits", {
                    method: "POST",
                    ...(encoding === "json"
                        ? {
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify(input),
                          }
                        : { body: form }),
                }),
                {} as CloudflareBindings,
            );
            expect(response.status).toBe(400);
        },
    );
    it.each(["json", "multipart"])(
        "rejects an unparseable size instead of falling back to the default",
        async (encoding) => {
            const app = new Hono<Env>().post(
                "/v1/images/edits",
                prepareOpenAIImageEdit,
                () => new Response("unexpected"),
            );
            const form = new FormData();
            form.set("prompt", "make it blue");
            form.set("size", "1024 by 1024");
            form.append(
                "image",
                new Blob(["first"], { type: "image/png" }),
                "one.png",
            );
            const input = {
                prompt: "make it blue",
                image: "https://example.com/one.png",
                size: "1024 by 1024",
            };
            const response = await app.fetch(
                new Request("https://gen.pollinations.ai/v1/images/edits", {
                    method: "POST",
                    ...(encoding === "json"
                        ? {
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify(input),
                          }
                        : { body: form }),
                }),
                {} as CloudflareBindings,
            );
            expect(response.status).toBe(400);
        },
    );

    it("accepts a well-formed size on generation and edit requests", () => {
        for (const size of ["512x512", "1024x1024", "512 x 768", "auto"]) {
            expect(
                CreateImageRequestSchema.safeParse({ prompt: "x", size })
                    .success,
            ).toBe(true);
            expect(
                CreateImageEditRequestSchema.safeParse({
                    prompt: "x",
                    image: "https://example.com/image.png",
                    size,
                }).success,
            ).toBe(true);
        }
        const overflow = "9".repeat(309);
        for (const size of [
            "abc",
            "1024 by 1024",
            "1024",
            "x",
            "",
            `${overflow}x768`,
            `${overflow}x${overflow}`,
        ]) {
            expect(
                CreateImageRequestSchema.safeParse({ prompt: "x", size })
                    .success,
            ).toBe(false);
        }
    });

    it("generates an uppercase X size at both requested dimensions", async () => {
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("model", {
                    requested: "flux",
                    resolved: "flux",
                    definition: {} as Env["Variables"]["model"]["definition"],
                });
                await next();
            })
            .post(
                "/v1/images/generations",
                validator("json", CreateImageRequestSchema),
                prepareOpenAIImageGeneration,
                (c) => c.json(c.req.valid("json" as never)),
            );
        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    prompt: "a paper boat",
                    size: "1024X768",
                }),
            }),
            {} as CloudflareBindings,
        );
        expect(await response.json()).toMatchObject({
            width: 1024,
            height: 768,
        });
    });

    it("keeps a seed-less generation identity stable and out of the cache body", async () => {
        const app = generationIdentityApp();
        const results: {
            body: string;
            identity: string;
            input: Record<string, unknown>;
        }[] = [];
        for (let i = 0; i < 2; i++) {
            const response = await app.fetch(
                new Request(
                    "https://gen.pollinations.ai/v1/images/generations",
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            prompt: "a sunflower",
                            response_format: "url",
                        }),
                    },
                ),
                {} as CloudflareBindings,
            );
            expect(response.status).toBe(200);
            results.push(await response.json());
        }
        // The same seed-less request must join the first generation instead of
        // hashing a fresh random seed into every cache identity.
        expect(results[0].identity).toBe(results[1].identity);
        expect(JSON.parse(results[0].body)).not.toHaveProperty("seed");
        expect(JSON.parse(results[0].identity)).not.toHaveProperty("seed");
        expect(results[0].input).not.toHaveProperty("seed");
    });

    it("keeps an explicit seed in the generation identity", async () => {
        const response = await generationIdentityApp().fetch(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    prompt: "a sunflower",
                    response_format: "url",
                    seed: 123,
                }),
            }),
            {} as CloudflareBindings,
        );
        expect(response.status).toBe(200);
        const result = await response.json<{
            body: string;
            identity: string;
        }>();
        expect(JSON.parse(result.body).seed).toBe(123);
        expect(JSON.parse(result.identity).seed).toBe(123);
    });

    it("shares one cache entry between an uploaded file and the same image as a data URI", async () => {
        const bytes = new Uint8Array(512).fill(7);
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("model", {
                    requested: "flux",
                    resolved: "flux",
                    definition: {} as Env["Variables"]["model"]["definition"],
                });
                await next();
            })
            .post(
                "/v1/images/edits",
                ...ingestAs(),
                prepareOpenAIImageEdit,
                prepareGenerationRequest,
                (c) => c.json({ identity: c.var.generationCacheBody }),
            );
        const form = new FormData();
        form.set("prompt", "make it blue");
        form.append("image", new Blob([bytes], { type: "image/png" }), "a.png");
        const identities = await Promise.all(
            [
                {
                    headers: { "x-test-user": "user_a" } as HeadersInit,
                    body: form as BodyInit,
                },
                {
                    headers: {
                        "Content-Type": "application/json",
                        "x-test-user": "user_b",
                    },
                    body: JSON.stringify({
                        prompt: "make it blue",
                        image: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
                    }),
                },
            ].map(async (init) => {
                const response = await app.fetch(
                    new Request("https://gen.pollinations.ai/v1/images/edits", {
                        method: "POST",
                        ...init,
                    }),
                    env,
                );
                expect(response.status).toBe(200);
                return (await response.json<{ identity: string }>()).identity;
            }),
        );
        expect(identities[1]).toBe(identities[0]);
        expect(identities[1]).not.toContain("base64");

        // atob rejects data after the padding, so it must not share the key.
        const malformed = `data:image/png;base64,${Buffer.from(bytes.subarray(0, 511)).toString("base64")}AAAA`;
        const valid = `data:image/png;base64,${Buffer.from(bytes.subarray(0, 511)).toString("base64")}`;
        const keys = await Promise.all(
            [malformed, valid].map(async (image) => {
                const response = await app.fetch(
                    new Request("https://gen.pollinations.ai/v1/images/edits", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ prompt: "make it blue", image }),
                    }),
                    env,
                );
                return (await response.json<{ identity: string }>()).identity;
            }),
        );
        expect(keys[0]).not.toBe(keys[1]);

        // The key follows the decoder: a parameter it ignores shares the
        // entry; a prefix it refuses does not.
        const [charset, upper, broken] = await Promise.all(
            [
                valid.replace(";base64", ";charset=utf-8;base64"),
                valid.replace("data:", "DATA:"),
                // The image parameters refuse a parameter without a value.
                valid.replace(";base64", ";broken;base64"),
            ].map(async (image) => {
                const response = await app.fetch(
                    new Request("https://gen.pollinations.ai/v1/images/edits", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ prompt: "make it blue", image }),
                    }),
                    env,
                );
                return (await response.json<{ identity: string }>()).identity;
            }),
        );
        expect(charset).toBe(keys[1]);
        expect(upper).not.toBe(keys[1]);
        expect(broken).not.toBe(keys[1]);
    });

    it("stores JSON data URIs like multipart files, sharing their cache entry", async () => {
        const bytes = new Uint8Array(1024 * 1024 + 1).fill(7);
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("model", {
                    requested: "flux",
                    resolved: "flux",
                    definition: {} as Env["Variables"]["model"]["definition"],
                });
                await next();
            })
            .post(
                "/v1/images/edits",
                ...ingestAs(2 * 1024 * 1024),
                prepareOpenAIImageEdit,
                prepareGenerationRequest,
                (c) =>
                    c.json({
                        body: c.var.generationRequestBody,
                        identity: c.var.generationCacheBody,
                    }),
            );
        const form = new FormData();
        form.set("prompt", "make it blue");
        form.append("image", new Blob([bytes], { type: "image/png" }), "a.png");
        const jsonBody = JSON.stringify({
            prompt: "make it blue",
            image: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
        });
        const [json, multipart] = await Promise.all(
            [
                {
                    headers: {
                        "Content-Type": "application/json",
                        "Content-Length": String(jsonBody.length),
                    },
                    body: jsonBody,
                },
                { body: form },
            ].map(async (init) => {
                const response = await app.fetch(
                    new Request("https://gen.pollinations.ai/v1/images/edits", {
                        method: "POST",
                        ...init,
                    }),
                    env,
                );
                expect(response.status).toBe(200);
                return response.json<{ body: string; identity: string }>();
            }),
        );
        // The replay carries the stored URL, not the image.
        expect(json.body.length).toBeLessThan(1024);
        expect(JSON.parse(json.body).image[0].image_url).toMatch(
            /^https:\/\/media\.pollinations\.ai\/i_[0-9a-f]{64}$/,
        );
        expect(json.identity).toBe(multipart.identity);
    });

    it("stores large generation data URIs, sharing one cache entry across accounts", async () => {
        const bytes = new Uint8Array(1024 * 1024 + 1).fill(7);
        const app = generationIdentityApp().basePath("/stored");
        app.post(
            "/v1/images/generations",
            ...ingestAs(2 * 1024 * 1024),
            validator("json", CreateImageRequestSchema),
            prepareOpenAIImageGeneration,
            (c) =>
                c.json({
                    body: c.var.generationRequestBody,
                    identity: c.var.generationCacheBody,
                }),
        );
        const body = JSON.stringify({
            prompt: "a sunflower",
            image: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
        });
        const [a, b] = await Promise.all(
            ["user_a", "user_b"].map(async (user) => {
                const response = await app.fetch(
                    new Request(
                        "https://gen.pollinations.ai/stored/v1/images/generations",
                        {
                            method: "POST",
                            headers: {
                                "Content-Type": "application/json",
                                "Content-Length": String(body.length),
                                "x-test-user": user,
                            },
                            body,
                        },
                    ),
                    env,
                );
                expect(response.status).toBe(200);
                return response.json<{ body: string; identity: string }>();
            }),
        );
        // Each account replays its own stored copy; both share the result.
        expect(a.body.length).toBeLessThan(1024);
        expect(JSON.parse(a.body).image).toMatch(
            /^https:\/\/media\.pollinations\.ai\/i_[0-9a-f]{64}$/,
        );
        expect(JSON.parse(a.body).image).not.toBe(JSON.parse(b.body).image);
        expect(a.identity).toBe(b.identity);
    });

    it.each(["json", "multipart"])(
        "passes an explicit seed through %s edits",
        async (encoding) => {
            const app = new Hono<Env>()
                .use("*", async (c, next) => {
                    c.set("model", {
                        requested: "flux",
                        resolved: "flux",
                        definition:
                            {} as Env["Variables"]["model"]["definition"],
                    });
                    await next();
                })
                .post(
                    "/v1/images/edits",
                    ...ingestAs(),
                    prepareOpenAIImageEdit,
                    (c) => c.json({ input: c.req.valid("json" as never) }),
                );
            const form = new FormData();
            form.set("prompt", "make it blue");
            form.set("seed", "123");
            form.append(
                "image",
                new Blob(["first"], { type: "image/png" }),
                "one.png",
            );
            const response = await app.fetch(
                new Request("https://gen.pollinations.ai/v1/images/edits", {
                    method: "POST",
                    ...(encoding === "json"
                        ? {
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                  prompt: "make it blue",
                                  seed: 123,
                                  image: [
                                      {
                                          image_url:
                                              "https://example.com/one.png",
                                      },
                                  ],
                              }),
                          }
                        : { body: form }),
                }),
                env,
            );
            expect(response.status).toBe(200);
            const result = await response.json<{ input: { seed?: number } }>();
            expect(result.input.seed).toBe(123);
        },
    );
    it.each(["0", "2", "1.5", "many"])(
        "rejects unsupported multipart image count %s before generation",
        async (count) => {
            let generated = false;
            const app = new Hono<Env>()
                .use("*", async (c, next) => {
                    c.set("model", {
                        requested: "flux",
                        resolved: "flux",
                        definition:
                            {} as Env["Variables"]["model"]["definition"],
                    });
                    await next();
                })
                .post("/v1/images/edits", prepareOpenAIImageEdit, () => {
                    generated = true;
                    return new Response("generated");
                });
            const form = new FormData();
            form.set("prompt", "make it blue");
            form.set("image", "https://example.com/image.png");
            form.set("n", count);
            const response = await app.fetch(
                new Request("https://gen.pollinations.ai/v1/images/edits", {
                    method: "POST",
                    body: form,
                }),
                {} as CloudflareBindings,
            );
            expect(response.status).toBe(400);
            expect(generated).toBe(false);
        },
    );
    it("rejects an invalid seed on multipart edits", async () => {
        const app = new Hono<Env>().post(
            "/v1/images/edits",
            prepareOpenAIImageEdit,
            () => new Response("unexpected"),
        );
        const form = new FormData();
        form.set("prompt", "make it blue");
        form.set("seed", "not-a-number");
        form.append(
            "image",
            new Blob(["first"], { type: "image/png" }),
            "one.png",
        );
        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/images/edits", {
                method: "POST",
                body: form,
            }),
            {} as CloudflareBindings,
        );
        expect(response.status).toBe(400);
    });
    it.each(["json", "multipart"])(
        "keeps %s edit identity stable across response formats and executor replay",
        async (encoding) => {
            const app = new Hono<Env>()
                .use("*", async (c, next) => {
                    c.set("model", {
                        requested: "flux",
                        resolved: "flux",
                        definition:
                            {} as Env["Variables"]["model"]["definition"],
                    });
                    await next();
                })
                .post(
                    "/v1/images/edits",
                    ...ingestAs(),
                    prepareOpenAIImageEdit,
                    prepareGenerationRequest,
                    (c) =>
                        c.json({
                            body: c.var.generationRequestBody,
                            identity: c.var.generationCacheBody,
                            contentType: c.var.generationRequestContentType,
                            input: c.req.valid("json" as never),
                        }),
                )
                .post(
                    "/generation-executor/v1/images/edits",
                    prepareOpenAIImageEditReplay,
                    prepareGenerationRequest,
                    (c) =>
                        c.json({
                            identity: c.var.generationCacheBody,
                            input: c.req.valid("json" as never),
                        }),
                );
            const results = [];
            for (const [response_format, user] of [
                ["b64_json", "user_a"],
                ["url", "user_a"],
                ["url", "user_b"],
            ]) {
                const form = new FormData();
                form.set("prompt", "make it blue");
                form.set("duration", "3");
                form.set("audio", "false");
                form.set("response_format", response_format);
                form.append(
                    "image",
                    new Blob(["first"], { type: "image/png" }),
                    "one.png",
                );
                form.append(
                    "image[]",
                    new Blob(["second"], { type: "image/png" }),
                    "two.png",
                );
                const request = new Request(
                    "https://gen.pollinations.ai/v1/images/edits",
                    {
                        method: "POST",
                        ...(encoding === "json"
                            ? {
                                  headers: {
                                      "Content-Type": "application/json",
                                      "x-test-user": user,
                                  },
                                  body: JSON.stringify({
                                      prompt: "make it blue",
                                      duration: 3,
                                      audio: false,
                                      image: [
                                          {
                                              image_url:
                                                  "https://example.com/one.png",
                                          },
                                          {
                                              image_url:
                                                  "https://example.com/two.png",
                                          },
                                      ],
                                      response_format,
                                  }),
                              }
                            : { headers: { "x-test-user": user }, body: form }),
                    },
                );
                const response = await app.fetch(request, env);
                expect(response.status).toBe(200);
                const result = await response.json<{
                    body: string;
                    identity: string;
                    contentType: string;
                    input: { image: string[]; response_format: string };
                }>();
                expect(JSON.parse(result.body)).toMatchObject({
                    duration: encoding === "json" ? 3 : "3",
                    audio: encoding === "json" ? false : "false",
                });
                expect(result.input.response_format).toBe(response_format);
                expect(result.input.image).toHaveLength(2);
                expect(JSON.parse(result.body)).not.toHaveProperty("seed");
                expect(JSON.parse(result.body)).not.toHaveProperty(
                    "response_format",
                );
                if (encoding === "multipart") {
                    // The files are stored; the replay carries their URLs.
                    for (const url of result.input.image)
                        expect(url).toMatch(
                            /^https:\/\/media\.pollinations\.ai\/i_[0-9a-f]{64}$/,
                        );
                    expect(
                        JSON.parse(result.body).image.map(
                            ({ image_url }: { image_url: string }) => image_url,
                        ),
                    ).toEqual(result.input.image);
                    expect(result.identity).not.toContain("media.pollinations");
                }
                const replay = await app.fetch(
                    new Request(
                        "https://gen.pollinations.ai/generation-executor/v1/images/edits",
                        {
                            method: "POST",
                            headers: { "Content-Type": result.contentType },
                            body: result.body,
                        },
                    ),
                    env,
                );
                expect(replay.status).toBe(200);
                const replayed = await replay.json<{
                    identity: string;
                    input: { image: string[] };
                }>();
                expect(replayed.input.image).toEqual(result.input.image);
                // The executor reuses the entry's cache key, so only a JSON
                // replay must rebuild the same identity.
                if (encoding === "json")
                    expect(replayed.identity).toBe(result.identity);
                results.push(result);
            }
            expect(results[0].identity).toBe(results[1].identity);
            // Another account's copy of the same images shares the cache entry.
            expect(results[2].identity).toBe(results[0].identity);
            if (encoding === "multipart") {
                expect(results[1].input.image).toEqual(results[0].input.image);
                expect(results[2].input.image).not.toEqual(
                    results[0].input.image,
                );
            }
            const changedInput = JSON.parse(results[0].body);
            changedInput.image[0].image_url =
                "https://example.com/different.png";
            const changed = await app.fetch(
                new Request("https://gen.pollinations.ai/v1/images/edits", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(changedInput),
                }),
                env,
            );
            expect(
                (await changed.json<{ identity: string }>()).identity,
            ).not.toBe(results[0].identity);
        },
    );
    it("does not apply safety again when replaying an image edit", async () => {
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("model", {
                    requested: "flux",
                    resolved: "flux",
                    definition: {} as Env["Variables"]["model"]["definition"],
                });
                await next();
            })
            .post("/v1/images/edits", prepareOpenAIImageEditReplay, (c) =>
                c.json(c.req.valid("json" as never)),
            );

        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/images/edits", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    prompt: "already checked",
                    image: [{ image_url: "https://example.com/image.png" }],
                    safe: "true",
                }),
            }),
            {} as CloudflareBindings,
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            prompt: "already checked",
            image: ["https://example.com/image.png"],
            safe: "true",
        });
    });
    it("labels base64 video responses with their media type", async () => {
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("model", {
                    requested: "owner/video",
                    resolved: "owner/video",
                    definition: {} as Env["Variables"]["model"]["definition"],
                });
                c.req.addValidatedData("json", await c.req.json());
                await next();
            })
            .post(
                "/v1/images/generations",
                formatOpenAIImageResponse,
                () =>
                    new Response(new Uint8Array([0, 1, 2, 3]), {
                        headers: { "Content-Type": "video/mp4" },
                    }),
            );

        const response = await app.fetch(
            new Request("https://gen.pollinations.ai/v1/images/generations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    prompt: "a paper boat",
                    model: "owner/video",
                    response_format: "b64_json",
                }),
            }),
            {} as CloudflareBindings,
        );
        const result = await response.json<{
            data: Array<{ b64_json: string; media_type?: string }>;
        }>();

        expect(response.status).toBe(200);
        expect(result.data[0]?.media_type).toBe("video/mp4");
    });

    it("rejects native-only references before they can reach the POST cache", async () => {
        let originHits = 0;
        const app = new Hono<Env>();
        app.onError((error) => {
            if (error instanceof ValidationError) {
                return new Response(error.message, { status: 400 });
            }
            return new Response("unexpected error", { status: 500 });
        });
        app.post(
            "/v1/images/generations",
            validator("json", CreateImageRequestSchema),
            prepareOpenAIImageGeneration,
            imageCache,
            () => {
                originHits += 1;
                return new Response("origin");
            },
        );

        for (const field of [
            "reference_images",
            "reference_videos",
            "reference_audios",
        ] as const) {
            const response = await app.fetch(
                new Request(
                    "https://gen.pollinations.ai/v1/images/generations",
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            prompt: "a paper boat",
                            model: "seedance-2.0",
                            [field]: [`https://media.example/${field}-one.bin`],
                        }),
                    },
                ),
                {} as CloudflareBindings,
            );

            expect(response.status, field).toBe(400);
        }

        expect(originHits).toBe(0);
    });

    it("rejects out-of-range seeds before they can reach the POST cache", async () => {
        let originHits = 0;
        const app = new Hono<Env>();
        app.onError((error) => {
            if (error instanceof ValidationError) {
                return new Response(error.message, { status: 400 });
            }
            return new Response("unexpected error", { status: 500 });
        });
        app.post(
            "/v1/images/generations",
            validator("json", CreateImageRequestSchema),
            prepareOpenAIImageGeneration,
            imageCache,
            () => {
                originHits += 1;
                return new Response("origin");
            },
        );

        for (const seed of [-5, 3000000000, 12.5, "not-a-number"]) {
            const response = await app.fetch(
                new Request(
                    "https://gen.pollinations.ai/v1/images/generations",
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            prompt: "a paper boat",
                            seed,
                        }),
                    },
                ),
                {} as CloudflareBindings,
            );

            expect(response.status, String(seed)).toBe(400);
        }

        expect(originHits).toBe(0);
    });

    it.each(["url", "b64_json"])(
        "serves %s and a file link for objects cached before model metadata was stored",
        async (response_format) => {
            const bucket = createTestR2Bucket();
            // The request identifies itself: its own path plus a hash of the
            // parameters that shape the file. Response format is not one of them.
            const cacheUrl = new URL(
                "https://gen.pollinations.ai/v1/images/generations",
            );
            cacheUrl.searchParams.set(
                "__request_body",
                await hashGenerationCacheIdentity(
                    "media",
                    normalizedJsonBody(
                        JSON.stringify({
                            prompt: "a cat",
                            model: "flux",
                            width: 1024,
                            height: 1024,
                            quality: "medium",
                            seed: 7,
                        }),
                    ),
                ),
            );
            await bucket.put(
                await generateCacheKey(cacheUrl),
                new TextEncoder().encode("legacy-image"),
                { httpMetadata: { contentType: "image/jpeg" } },
            );

            const app = new Hono<Env>()
                .use("*", async (c, next) => {
                    c.set("log", testLog);
                    c.set("requestId", "test-request");
                    c.set("model", {
                        requested: "flux",
                        resolved: "flux",
                        definition:
                            {} as Env["Variables"]["model"]["definition"],
                    });
                    c.req.addValidatedData("json", await c.req.json());
                    await next();
                })
                .post(
                    "/v1/images/generations",
                    prepareOpenAIImageGeneration,
                    formatOpenAIImageResponse,
                    imageCache,
                    () =>
                        new Response("origin should not run", { status: 500 }),
                );
            const ctx = createExecutionContext();
            const response = await app.fetch(
                new Request(
                    "https://gen.pollinations.ai/v1/images/generations",
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            prompt: "a cat",
                            model: "flux",
                            size: "1024x1024",
                            quality: "standard",
                            seed: 7,
                            response_format,
                        }),
                    },
                ),
                {
                    MEDIA: new MediaUpload(ctx, {
                        MEDIA_BUCKET: bucket,
                        DB: env.DB,
                        MAX_FILE_SIZE: "104857600",
                    }),
                } as unknown as CloudflareBindings,
                ctx,
            );
            const result = await response.json<{
                data: Array<{
                    url?: string;
                    b64_json?: string;
                    media_type?: string;
                }>;
                usage: { total_tokens: number };
            }>();
            await waitOnExecutionContext(ctx);

            expect(response.status).toBe(200);
            expect(response.headers.get("x-cache")).toBe("HIT");
            expect(response.headers.get("x-model-used")).toBe("flux");
            const url = `https://media.pollinations.ai/${await generateCacheKey(cacheUrl)}`;
            expect(response.headers.get("Link")).toBe(
                `<${url}>; rel="enclosure"`,
            );
            expect(response.headers.has("X-Media-URL")).toBe(false);
            if (response_format === "url") {
                expect(result.data[0]?.url).toBe(url);
            } else {
                expect(result.data[0]?.b64_json).toBe(btoa("legacy-image"));
                expect(result.data[0]?.url).toBeUndefined();
            }
            // Base64 bytes arrive without a Content-Type, so the declared type
            // is how a caller names the file; it must be present for JPEG too.
            expect(result.data[0]?.media_type).toBe("image/jpeg");
            expect(result.usage.total_tokens).toBe(0);
        },
    );
});
