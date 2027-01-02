import { UpstreamError } from "@shared/error.ts";
import { falBillableUnits } from "../../image/utils/falBillableUnits.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import {
    absorbProviderCost,
    assertGlb,
    downloadMesh,
    requirePrompt,
    toUpstreamError,
} from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { extractFalModelMesh, runFalJobResponse } from "./falClient.ts";

export async function callTripoP2(
    prompt: string,
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requirePrompt(prompt, params.model);
    if (params.image.length || Array.from(prompt).length > 1024) {
        throw new UpstreamError(400, {
            message: "This model accepts text only, up to 1024 characters",
        });
    }
    try {
        const response = await runFalJobResponse({
            endpoint: "tripo3d/p2/text-to-3d",
            input: {
                prompt,
                face_limit: 10000,
                quad: false,
                texture: true,
                pbr: true,
                texture_quality: "standard",
                texture_version: "v3.5-20260815",
                export_uv: true,
                ...(params.seed === undefined
                    ? {}
                    : {
                          image_seed: params.seed,
                          model_seed: params.seed,
                          texture_seed: params.seed,
                      }),
            },
        });
        const billableUnits = falBillableUnits(response);
        // 110 fal credits × $0.01 = one $1.10 catalog generation.
        // Normalize the reported quantity, never assume one generation.
        const usage = { completionImageTokens: billableUnits / 110 };
        return await absorbProviderCost(usage, undefined, async () => {
            const data = (await response.json()) as Record<string, unknown>;
            const buffer = await downloadMesh(extractFalModelMesh(data).url);
            assertGlb(buffer);
            return {
                buffer,
                contentType: "model/gltf-binary",
                trackingData: { usage },
            };
        });
    } catch (error) {
        throw toUpstreamError(error);
    }
}
