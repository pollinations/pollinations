import { base64ToBuffer } from "../../image/utils/imageDownload.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import { requireImages, toUpstreamError } from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { InferenceportError, runInferenceport } from "./inferenceportClient.ts";

export async function callTripoSr(
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requireImages(params, "stability-ai/triposr");

    try {
        const result = await runInferenceport({
            model: "tripoSR",
            imageUrls: [params.image[0]],
        });
        if (!result.glbBase64) {
            throw new InferenceportError(
                "stability-ai/triposr returned no GLB output",
            );
        }
        return {
            buffer: base64ToBuffer(result.glbBase64),
            contentType: "model/gltf-binary",
            trackingData: {
                usage: { completionImageTokens: 1 },
                ...(result.cost !== undefined
                    ? { providerBilling: { units: result.cost, unitCost: 1 } }
                    : {}),
            },
        };
    } catch (err) {
        throw toUpstreamError(err);
    }
}
