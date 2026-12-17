import { afterEach, describe, expect, it, vi } from "vitest";
import { syncImageEnv } from "../../src/image/env.ts";

function setImageEnv(vars: Partial<CloudflareBindings>) {
    syncImageEnv(vars as never, Object.keys(vars) as never);
}

import {
    callAzureFlux2,
    callAzureFlux11Pro,
    callAzureFluxKontext,
} from "../../src/image/models/azureFluxKontextModel.ts";
import { callAzureMaiImage } from "../../src/image/models/azureMaiImageModel.ts";
import { callInferencePortImage } from "../../src/image/models/inferencePortImageModel.ts";
import type { ImageParams } from "../../src/image/params.ts";

const USER_INFO = {
    authenticated: true,
    tokenAuth: false,
    referrerAuth: false,
    bypass: false,
    reason: "test",
    userId: "user-1",
    username: "tester",
    debugInfo: {},
};

const BASE_PARAMS = {
    model: "black-forest-labs/flux.1.1-pro",
    width: 1024,
    height: 1024,
    seed: 1,
    enhance: false,
    nologo: true,
    negative_prompt: "",
    nofeed: true,
    safe: false,
    quality: "medium",
    image: [],
    transparent: false,
} as unknown as ImageParams;

afterEach(() => {
    vi.restoreAllMocks();
});

describe("Direct image provider fetch hardening", () => {
    it("pins redirect: manual and AbortSignal timeout on Azure Flux, Azure MAI, and InferencePort image calls", async () => {
        setImageEnv({
            AZURE_MYCELI_PROD_API_KEY: "test-azure-key",
            INFERENCEPORT_API_KEY: "test-ip-key",
        } as unknown as CloudflareBindings);

        const providerInits: (RequestInit | undefined)[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const url = String(input);
                if (url.includes("contentsafety")) {
                    return Response.json({ categoriesAnalysis: [] });
                }
                providerInits.push(init);
                if (url.includes("/mai/v1/images")) {
                    return Response.json({
                        data: [
                            { b64_json: Buffer.from("png").toString("base64") },
                        ],
                        usage: { num_output_tokens: 100 },
                    });
                }
                if (url.includes("api.inferenceport.ai")) {
                    return Response.json({
                        data: [
                            { b64_json: Buffer.from("png").toString("base64") },
                        ],
                        usage: { image_count: 1 },
                    });
                }
                return Response.json({
                    data: [{ b64_json: Buffer.from("png").toString("base64") }],
                    request_meta: { input_mp: 0, output_mp: 1 },
                });
            },
        );

        await callAzureFluxKontext("a lighthouse", BASE_PARAMS, USER_INFO);
        await callAzureFlux11Pro("a lighthouse", BASE_PARAMS, USER_INFO);
        await callAzureFlux2(
            "a lighthouse",
            {
                ...BASE_PARAMS,
                model: "black-forest-labs/flux.2-pro",
            } as ImageParams,
            USER_INFO,
        );
        await callAzureMaiImage(
            "a lighthouse",
            { ...BASE_PARAMS, model: "microsoft/mai-image-2.7" } as ImageParams,
            USER_INFO,
        );
        await callInferencePortImage(
            "a lighthouse",
            {
                ...BASE_PARAMS,
                model: "inferenceport-ai/lightning-image-turbo",
            } as ImageParams,
            USER_INFO,
        );

        expect(providerInits).toHaveLength(5);
        for (const init of providerInits) {
            expect(init?.redirect).toBe("manual");
            expect(init?.signal).toBeInstanceOf(AbortSignal);
        }
    });

    it("wraps network/timeout failures as UpstreamError 502 and caps oversized InferencePort error bodies", async () => {
        setImageEnv({
            AZURE_MYCELI_PROD_API_KEY: "test-azure-key",
            INFERENCEPORT_API_KEY: "test-ip-key",
        } as unknown as CloudflareBindings);

        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            if (String(input).includes("contentsafety")) {
                return Response.json({ categoriesAnalysis: [] });
            }
            throw new DOMException("The operation timed out.", "TimeoutError");
        });

        await expect(
            callAzureFluxKontext("a lighthouse", BASE_PARAMS, USER_INFO),
        ).rejects.toMatchObject({ status: 502 });
        await expect(
            callAzureMaiImage(
                "a lighthouse",
                {
                    ...BASE_PARAMS,
                    model: "microsoft/mai-image-2.7",
                } as ImageParams,
                USER_INFO,
            ),
        ).rejects.toMatchObject({ status: 502 });
        await expect(
            callInferencePortImage("a lighthouse", BASE_PARAMS, USER_INFO),
        ).rejects.toMatchObject({ status: 502 });

        // Oversized InferencePort error response is capped at 64 KiB and stream cancelled
        let cancelled = false;
        const hugeStream = new ReadableStream({
            pull(controller) {
                controller.enqueue(new Uint8Array(32 * 1024).fill(65));
            },
            cancel() {
                cancelled = true;
            },
        });
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            if (String(input).includes("contentsafety")) {
                return Response.json({ categoriesAnalysis: [] });
            }
            return new Response(hugeStream, { status: 500 });
        });

        await expect(
            callInferencePortImage("a lighthouse", BASE_PARAMS, USER_INFO),
        ).rejects.toMatchObject({
            status: 500,
            responseBody: expect.stringMatching(/^A{65536}$/),
        });
        expect(cancelled).toBe(true);
    });
});
