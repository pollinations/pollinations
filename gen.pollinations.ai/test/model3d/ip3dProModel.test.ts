import { env } from "cloudflare:test";
import { getModel3dModelsInfo } from "@shared/registry/model-info.ts";
import {
    calculateUsageBilling,
    getRegistryModelDefinition,
} from "@shared/registry/registry.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quoteMediaRequest } from "../../src/image/quote.ts";
import { createAndReturnModel3d } from "../../src/model3d/createAndReturnModel3d.ts";
import { syncModel3dEnvironment } from "../../src/model3d/env.ts";
import { Model3dParamsSchema } from "../../src/model3d/params.ts";
import {
    Generate3dRequestBodySchema,
    Generate3dRequestQueryParamsSchema,
} from "../../src/schemas/model3d.ts";

const model = "inferenceport-ai/ip3d-v1.0-pro";
const upstream = "ip3d-v1.0-pro";
const definition = getRegistryModelDefinition(model);
const rates = [
    ["high", 1.29],
    ["medium", 1.09],
    ["ultra", 3.09],
] as const;
const images = Array.from(
    { length: 4 },
    (_, i) => `https://example.com/ref-${i}.png`,
);
const glb = Buffer.alloc(24);
glb.write("glTF");
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(24, 8);
glb.writeUInt32LE(4, 12);
glb.write("JSON{}  ", 16);

beforeEach(() =>
    syncModel3dEnvironment({ ...env, INFERENCEPORT_API_KEY: "test-only" }),
);
afterEach(() => vi.restoreAllMocks());

describe("IP3D v1.0 Pro", () => {
    it("lists the exact paid-only model, resolution defaults and image prices", () => {
        const info = getModel3dModelsInfo().find(
            (entry) => entry.name === model,
        );
        expect(info).toMatchObject({
            aliases: [],
            publisher: "InferencePort AI",
            paid_only: true,
            input_modalities: ["text", "image"],
            max_reference_images: 4,
            resolutions: ["high", "medium", "ultra"],
            pricing: {
                completionImageTokens: "1.29",
                promptImageTokens: "0.03",
            },
        });
        expect(definition.provider).toBe("inferenceport");
        expect(definition.fallbacks ?? []).toEqual([]);
        for (const schema of [
            Generate3dRequestBodySchema,
            Generate3dRequestQueryParamsSchema,
        ]) {
            const parsed = Model3dParamsSchema.parse(schema.parse({ model }));
            expect(parsed.resolution).toBe("high");
        }
        expect(
            Model3dParamsSchema.safeParse({ model, resolution: "low" }).success,
        ).toBe(false);
    });

    it.each(rates)(
        "quotes and bills every image count at %s",
        (resolution, rate) => {
            for (let count = 0; count <= 4; count++) {
                const params = Model3dParamsSchema.parse({
                    model,
                    resolution,
                    image: images.slice(0, count),
                });
                const expected = rate + count * 0.03;
                const usage = {
                    completionImageTokens: 1,
                    promptImageTokens: count,
                };
                expect(
                    quoteMediaRequest(model, definition, params),
                ).toBeCloseTo(expected, 10);
                const rated = calculateUsageBilling({
                    model,
                    usage,
                    servedBy: definition,
                    input: { resolution },
                });
                expect(rated.cost.totalCost).toBeCloseTo(expected, 10);
                expect(rated.price.totalPrice).toBeCloseTo(expected, 10);
            }
        },
    );

    it.each(rates)(
        "submits text and reference images at %s, then bills the actual receipt",
        async (resolution, rate) => {
            const receipt = rate + 0.12;
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockResolvedValueOnce(
                    Response.json({ job_id: "job-id" }, { status: 202 }),
                )
                .mockResolvedValueOnce(
                    Response.json({
                        status: "completed",
                        data: [{ model_glb_b64_bytes: glb.toString("base64") }],
                        usage: { payg_credits_charged: receipt },
                    }),
                );
            const params = Model3dParamsSchema.parse({
                model,
                resolution,
                image: images,
            });
            const result = await createAndReturnModel3d("a chair", params);
            expect(result).toMatchObject({
                buffer: glb,
                contentType: "model/gltf-binary",
                trackingData: {
                    usage: { completionImageTokens: 1, promptImageTokens: 4 },
                    providerBilling: { units: receipt, unitCost: 1 },
                },
            });
            expect(fetchSpy.mock.calls[0]?.[0]).toBe(
                "https://api.inferenceport.ai/v1/3d/generations",
            );
            expect(
                JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)),
            ).toEqual({
                model: upstream,
                prompt: "a chair",
                image_urls: images,
                resolution,
            });
            expect(fetchSpy.mock.calls[1]?.[0]).toBe(
                "https://api.inferenceport.ai/v1/3d/jobs/job-id?include_model=false",
            );
            const billed = calculateUsageBilling({
                model,
                servedBy: definition,
                usage: result.trackingData?.usage ?? {},
                input: {
                    resolution,
                    providerBilling: result.trackingData?.providerBilling,
                },
            });
            expect(billed.price.totalPrice).toBeCloseTo(receipt, 10);
        },
    );

    it("downloads the GLB as a binary file and retries a failed download", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json({ job_id: "job-id" }))
            .mockResolvedValueOnce(
                Response.json({
                    status: "completed",
                    data: [{ model_url: "/v1/3d/jobs/job-id/model" }],
                }),
            )
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(new Response(new Uint8Array(glb)));
        const pending = createAndReturnModel3d(
            "a chair",
            Model3dParamsSchema.parse({ model }),
        );
        // waitFor moves the fake clock along, past the pause before the retry.
        await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(4), {
            timeout: 4_000,
            interval: 1_000,
        });
        const result = await pending;
        vi.useRealTimers();
        expect(result.buffer).toEqual(glb);
        expect(fetchSpy.mock.calls[3]?.[0]).toBe(
            "https://api.inferenceport.ai/v1/3d/jobs/job-id/model",
        );
    });

    it("uses the listed tier for a text-only result without a receipt", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json({ job_id: "job-id" }))
            .mockResolvedValueOnce(
                Response.json({
                    status: "completed",
                    data: [{ model_glb_b64_bytes: glb.toString("base64") }],
                }),
            );
        const params = Model3dParamsSchema.parse({ model });
        const result = await createAndReturnModel3d("a chair", params);
        expect(result.trackingData).toEqual({
            usage: { completionImageTokens: 1 },
        });
        expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
            model: upstream,
            prompt: "a chair",
            image_urls: [],
            resolution: "high",
        });
    });

    it("rejects invalid input before submission", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            createAndReturnModel3d(
                " ",
                Model3dParamsSchema.parse({ model, image: images }),
            ),
        ).rejects.toThrow("requires a text prompt");
        await expect(
            createAndReturnModel3d(
                "chair",
                Model3dParamsSchema.parse({
                    model,
                    image: [...images, images[0]],
                }),
            ),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("preserves a real charge if the completed GLB is invalid", async () => {
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json({ job_id: "job-id" }))
            .mockResolvedValueOnce(
                Response.json({
                    status: "completed",
                    data: [{ model_glb_b64_bytes: "Zm9v" }],
                    usage: { payg_credits_charged: 1.29 },
                }),
            );
        await expect(
            createAndReturnModel3d(
                "chair",
                Model3dParamsSchema.parse({ model }),
            ),
        ).rejects.toMatchObject({
            status: 502,
            billedPricingInput: {
                providerBilling: { units: 1.29, unitCost: 1 },
            },
        });
    });

    it("does not charge a failed provider job", async () => {
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json({ job_id: "job-id" }))
            .mockResolvedValueOnce(Response.json({ status: "failed" }));
        const error = await createAndReturnModel3d(
            "chair",
            Model3dParamsSchema.parse({ model }),
        ).catch((error) => error);
        expect(error).toMatchObject({ status: 502 });
        expect(error.billedUsage).toBeUndefined();
    });
});
