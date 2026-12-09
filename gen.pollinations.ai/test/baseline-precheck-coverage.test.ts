import { Hono } from "hono";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import type { Env } from "@/env.ts";
import { handleError } from "@shared/error.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import type { GenerationModelEntry } from "@/model-registry.ts";
import {
    enforceImageBaselinePreCheck,
    enforceImageBaselinePostCheck,
} from "@/middleware/baseline-safety.ts";
import { vi, describe, expect, it, beforeEach, afterEach } from "vitest";

const SAMPLE_IMAGE = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==",
    "base64",
);

function decisionResponse(choice = "benign") {
    return Response.json({
        model: "elephant-1",
        answers: {
            csam_or_minor_sexual: { type: "noul", noul: 0.01 },
            non_consensual_deepfake: { type: "noul", noul: 0.01 },
            content_bucket: {
                type: "choice",
                choice,
                probabilities: { benign: 0.9 },
                confidence: 0.9,
            },
        },
        usage: { input_tokens: 100, output_tokens: 0 },
    });
}

type Provider = string;

function fallbackEntryFor(provider: string): GenerationModelEntry {
    return {
        id: `fallback:${provider}`,
        aliases: [],
        eventType: "generate.image",
        supportedEndpoints: [],
        definition: {
            provider,
        } as GenerationModelEntry["definition"],
        info: {} as GenerationModelEntry["info"],
        visible: true,
    };
}

function createPreCheckApp(
    requestedProvider: Provider,
    fallbackProviders: Provider[] = [],
) {
    const app = new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("log", {
                error: () => {},
                info: () => {},
            } as any);
            c.set("requestId", "req-baseline-precheck");
            c.set("auth", { user: { id: "user-123" } } as Env["Variables"]["auth"]);
            c.set("model", {
                requested: "test-model",
                resolved: "test-model",
                definition: {
                    provider: requestedProvider,
                } as ModelVariables["model"]["definition"],
                fallbackEntries: fallbackProviders.map(fallbackEntryFor),
            } as ModelVariables["model"]);
            await next();
        })
        .post("/image", async (c) => {
            const body = await c.req.json<{ prompt: string }>();
            const { promptBucket } = await enforceImageBaselinePreCheck(
                c,
                body.prompt,
                [],
            );
            await enforceImageBaselinePostCheck(
                c,
                body.prompt,
                promptBucket,
                SAMPLE_IMAGE,
                "image/jpeg",
                undefined,
            );
            return c.json({ ok: true, promptBucket: promptBucket ?? null });
        });
    app.onError(handleError);
    return app;
}

const MODERATED_ENV = {
    ENVIRONMENT: "test",
    BASELINE_MODERATION_MODE: "enforce" as const,
    BASELINE_MODERATION_SCOPE: "self_hosted" as const,
    // FAIL_MODE deliberately unset: the default ("open") is what every
    // unconfigured environment ships.
    BASELINE_MODERATION_VISION_URL: "https://vision.test/classify",
    BASELINE_MODERATION_DECISION_URL: "https://decision.test/v1/systemone",
};

async function postPrompt(app: Hono<Env>, prompt: string) {
    const ctx = createExecutionContext();
    const res = await app.request(
        "/image",
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ prompt }),
        },
        MODERATED_ENV as any,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
}

describe("pre-check provider coverage (issue 165)", () => {
    let fetchSpy: ReturnType<typeof vi.spyOn>;
    let decisionCalls: Array<Record<string, unknown>>;

    beforeEach(() => {
        decisionCalls = [];
        fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input: any, init?: RequestInit) => {
                const url = String(input);
                if (url.includes("decision.test")) {
                    decisionCalls.push(JSON.parse(String(init?.body ?? "{}")));
                    return decisionResponse();
                }
                if (url.includes("vision.test")) {
                    return Response.json({ nsfw_score: 0.01 });
                }
                return new Response("not found", { status: 404 });
            },
        );
        vi.spyOn(console, "info").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("moderates the input stage when a non-vast primary has a vast fallback", async () => {
        // A community model (requested provider "community") whose declared
        // fallback is a vast GPU model: the request that fails over is served
        // by vast — the input-stage pre-check must see it.
        const app = createPreCheckApp("community", ["vast"]);
        const res = await postPrompt(app, "a perfectly safe prompt");
        expect(res.status).toBe(200);
        // RED on the PR head: the pre-check is gated on the REQUESTED
        // provider ("community"), so no decision call ever fires for the
        // prompt — the input stage runs unmoderated while the post-check
        // (which receives servedProvider) would have covered the vast leg.
        expect(decisionCalls.length).toBeGreaterThanOrEqual(1);
    });

    it("still skips the pre-check when no provider in the chain is moderated", async () => {
        const app = createPreCheckApp("community", ["fal"]);
        const res = await postPrompt(app, "a perfectly safe prompt");
        expect(res.status).toBe(200);
        expect(decisionCalls.length).toBe(0);
    });

    it("runs the pre-check for a vast primary as before", async () => {
        const app = createPreCheckApp("vast");
        const res = await postPrompt(app, "a perfectly safe prompt");
        expect(res.status).toBe(200);
        expect(decisionCalls.length).toBeGreaterThanOrEqual(1);
    });
});
