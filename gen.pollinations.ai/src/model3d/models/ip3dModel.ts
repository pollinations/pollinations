import { Buffer } from "node:buffer";
import { UpstreamError } from "@shared/error.ts";
import { base64ToBuffer } from "../../image/utils/imageDownload.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import {
    assertGlb,
    chargedError,
    requirePrompt,
    toUpstreamError,
} from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { runInferenceport } from "./inferenceportClient.ts";

// Reference renders plus reconstruction often pass five minutes. 14 minutes
// leaves one minute of a 15 minute limit for storing the GLB.
const IP3D_TIMEOUT_MS = 14 * 60 * 1_000;

export async function callIp3d(
    prompt: string,
    params: Model3dParams,
    upstreamModel: string,
): Promise<Model3dGenerationResult> {
    requirePrompt(prompt, params.model);
    if (params.image.length > 4)
        throw new UpstreamError(400, {
            message: "IP3D accepts up to four reference images.",
        });
    if (params.effort)
        throw new UpstreamError(400, {
            message: "Use resolution, not effort, for IP3D.",
        });

    try {
        const result = await runInferenceport({
            model: upstreamModel,
            prompt,
            imageUrls: params.image,
            resolution: params.resolution,
            timeoutMs: IP3D_TIMEOUT_MS,
            binaryModel: true,
        });
        const providerBilling =
            result.cost !== undefined
                ? { units: result.cost, unitCost: 1 }
                : undefined;
        let buffer: Buffer;
        try {
            buffer = result.downloadGlb
                ? Buffer.from(await result.downloadGlb())
                : base64ToBuffer(result.glbBase64 ?? "");
            assertGlb(buffer);
        } catch (error) {
            throw chargedError(error, providerBilling);
        }
        return {
            buffer,
            contentType: "model/gltf-binary",
            trackingData: {
                usage: {
                    completionImageTokens: 1,
                    ...(params.image.length
                        ? { promptImageTokens: params.image.length }
                        : {}),
                },
                ...(providerBilling ? { providerBilling } : {}),
            },
        };
    } catch (error) {
        throw toUpstreamError(error);
    }
}
