import type { Buffer } from "node:buffer";
import { base64ToBuffer } from "../../image/utils/imageDownload.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import { chargedError, requireImages, toUpstreamError } from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { InferenceportError, runInferenceport } from "./inferenceportClient.ts";

export const ASSET_HARVESTER_INFERENCEPORT_MODEL_ID = "asset-harvester";

export async function callAssetHarvester(
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requireImages(params, "nvidia/asset-harvester");

    try {
        const result = await runInferenceport({
            model: ASSET_HARVESTER_INFERENCEPORT_MODEL_ID,
            imageUrls: [params.image[0]],
        });
        const providerBilling =
            result.cost !== undefined
                ? { units: result.cost, unitCost: 1 }
                : undefined;
        let buffer: Buffer;
        try {
            buffer = base64ToBuffer(result.plyBase64 ?? "");
            if (!buffer.length)
                throw new InferenceportError(
                    "nvidia/asset-harvester returned no PLY output",
                );
        } catch (error) {
            throw chargedError(error, providerBilling);
        }
        return {
            buffer,
            contentType: "model/ply",
            trackingData: {
                usage: { completionImageTokens: 1 },
                ...(providerBilling ? { providerBilling } : {}),
            },
        };
    } catch (err) {
        throw toUpstreamError(err);
    }
}
