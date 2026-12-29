import type { PricingInput, Usage } from "@shared/registry/registry.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { callAssetHarvester } from "./models/assetHarvesterModel.ts";
import { callIp3d } from "./models/ip3dModel.ts";
import { callMeshy75 } from "./models/meshy75Model.ts";
import { callRodinFalAPI } from "./models/rodinModel.ts";
import { callSandflow } from "./models/sandflowModel.ts";
import { callSf3d } from "./models/sf3dModel.ts";
import { callTrellis2Fal } from "./models/trellis2FalModel.ts";
import { callTrellis2 } from "./models/trellis2Model.ts";
import { callTripoP2 } from "./models/tripoP2Model.ts";
import { callTripoSr } from "./models/triposrModel.ts";
import type { Model3dParams } from "./params.ts";

export interface Model3dGenerationResult {
    buffer: Buffer;
    contentType: string;
    trackingData?: {
        actualModel?: string;
        usage?: Usage;
        providerBilling?: PricingInput["providerBilling"];
    };
}

/** A model file from a download URL, stored without holding it in memory. */
export type StreamedModel3dGenerationResult = Omit<
    Model3dGenerationResult,
    "buffer"
> & {
    stream: ReadableStream<Uint8Array>;
    length?: number;
};

export async function createAndReturnModel3d(
    prompt: string,
    safeParams: Model3dParams,
    c?: Context<Env>,
): Promise<Model3dGenerationResult | StreamedModel3dGenerationResult> {
    switch (safeParams.model) {
        case "sandflow/dust-v1-9b":
        case "sandflow/sand3d-instant-v1":
        case "sandflow/sand3d-instant-v1:paid":
        case "sandflow/sand3d-object-v1":
            if (!c) throw new Error("Missing generation context");
            return callSandflow(c, prompt, safeParams);
        case "inferenceport-ai/ip3d-v1.0":
            return await callIp3d(prompt, safeParams, "ip3d-v1.0");
        case "microsoft/trellis-2":
            return await callTrellis2(safeParams);
        case "microsoft/trellis-2:fal":
            return await callTrellis2Fal(safeParams);
        case "nvidia/asset-harvester":
            return await callAssetHarvester(safeParams);
        case "stability-ai/sf3d":
            return await callSf3d(safeParams);
        case "hyper3d/rodin-2.5":
            return await callRodinFalAPI(prompt, safeParams);
        case "stability-ai/triposr":
            return await callTripoSr(safeParams);
        case "meshy/meshy-7.5":
            return callMeshy75(prompt, safeParams);
        case "tripo3d/p2":
            return await callTripoP2(prompt, safeParams);
        default:
            throw new Error(
                `3D generation not supported for model: ${safeParams.model}`,
            );
    }
}
