import { UpstreamError } from "@shared/error.ts";
import { falBillableUnits } from "../../image/utils/falBillableUnits.ts";
import type { StreamedModel3dGenerationResult } from "../createAndReturnModel3d.ts";
import { downloadMesh, requirePrompt, toUpstreamError } from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { extractFalModelMesh, runFalJobResponse } from "./falClient.ts";

export async function callMeshy75(
    prompt: string,
    params: Model3dParams,
): Promise<StreamedModel3dGenerationResult> {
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
        const data = (await response.json()) as Record<string, unknown>;
        const mesh = await downloadMesh(extractFalModelMesh(data).url, {
            glb: true,
        });
        return {
            ...mesh,
            contentType: "model/gltf-binary",
            trackingData: { usage: { completionImageTokens: units } },
        };
    } catch (error) {
        throw toUpstreamError(error);
    }
}
