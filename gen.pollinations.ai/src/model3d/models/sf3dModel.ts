import { base64ToBuffer } from "../../image/utils/imageDownload.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import { chargedError, requireImages, toUpstreamError } from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { InferenceportError, runInferenceport } from "./inferenceportClient.ts";

export async function callSf3d(
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requireImages(params, "stability-ai/sf3d");

    try {
        const result = await runInferenceport({
            model: "sf3d",
            imageUrls: [params.image[0]],
        });
        const providerBilling =
            result.cost !== undefined
                ? { units: result.cost, unitCost: 1 }
                : undefined;
        if (!result.glbBase64) {
            throw chargedError(
                new InferenceportError(
                    "stability-ai/sf3d returned no GLB output",
                ),
                providerBilling,
            );
        }
        return {
            buffer: base64ToBuffer(result.glbBase64),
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
