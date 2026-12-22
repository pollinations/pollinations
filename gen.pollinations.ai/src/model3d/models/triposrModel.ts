import type { Buffer } from "node:buffer";
import { base64ToBuffer } from "../../image/utils/imageDownload.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import {
    assertGlb,
    chargedError,
    requireImages,
    toUpstreamError,
} from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { runInferenceport } from "./inferenceportClient.ts";

export async function callTripoSr(
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requireImages(params, "stability-ai/triposr");

    try {
        const result = await runInferenceport({
            model: "tripoSR",
            imageUrls: [params.image[0]],
        });
        const providerBilling =
            result.cost !== undefined
                ? { units: result.cost, unitCost: 1 }
                : undefined;
        let buffer: Buffer;
        try {
            buffer = base64ToBuffer(result.glbBase64 ?? "");
            assertGlb(buffer);
        } catch (error) {
            throw chargedError(error, providerBilling);
        }
        return {
            buffer,
            contentType: "model/gltf-binary",
            trackingData: {
                usage: { completionImageTokens: 1 },
                ...(providerBilling ? { providerBilling } : {}),
            },
        };
    } catch (err) {
        throw toUpstreamError(err);
    }
}
