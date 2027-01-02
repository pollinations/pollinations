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

export async function callMeshy75(
    prompt: string,
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requirePrompt(prompt, params.model);
    if (params.image.length || Array.from(prompt).length > 800) {
        throw new UpstreamError(400, {
            message: "This model accepts text only, up to 800 characters",
        });
    }

    try {
        const response = await runFalJobResponse({
            endpoint: "meshy/v7.5/text-to-3d",
            input: { prompt, mode: "preview", target_formats: ["glb"] },
        });
        const units = falBillableUnits(response);
        const usage = { completionImageTokens: units };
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
