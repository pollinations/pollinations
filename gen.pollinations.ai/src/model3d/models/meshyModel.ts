import { UpstreamError } from "@shared/error.ts";
import { version } from "../../../package.json";
import { sleep } from "../../image/util.ts";
import type { Model3dGenerationResult } from "../createAndReturnModel3d.ts";
import { getModel3dEnv } from "../env.ts";
import { assertGlb, downloadMesh, requirePrompt } from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";

const ENDPOINT = "https://api.meshy.ai/openapi/v2/text-to-3d";

interface MeshyTask {
    status: string;
    consumed_credits?: number;
    model_urls?: { glb?: string };
}

export async function callMeshy(
    prompt: string,
    params: Model3dParams,
): Promise<Model3dGenerationResult> {
    requirePrompt(prompt, params.model);
    if (params.image.length || Array.from(prompt).length > 800) {
        throw new UpstreamError(400, {
            message: "This model accepts text only, up to 800 characters",
        });
    }
    const apiKey = getModel3dEnv("MESHY_API_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(502, {
            message: "Meshy is not configured",
        });
    }

    const submission = await meshyFetch<{ result?: string }>(apiKey, "", {
        prompt,
        ai_model: "latest",
        should_texture: false,
        target_formats: ["glb"],
    });
    if (!submission.result) {
        throw UpstreamError.fromProvider(502, {
            message: "Meshy did not return a task ID",
        });
    }

    while (true) {
        await sleep(5000);
        const task = await meshyFetch<MeshyTask>(
            apiKey,
            `/${encodeURIComponent(submission.result)}`,
        );
        if (task.status === "PENDING" || task.status === "IN_PROGRESS")
            continue;
        if (task.status !== "SUCCEEDED" || !task.model_urls?.glb) {
            throw UpstreamError.fromProvider(502, {
                message: "Meshy did not generate a GLB",
            });
        }
        const credits = task.consumed_credits;
        if (
            credits === undefined ||
            !Number.isInteger(credits) ||
            credits <= 0
        ) {
            throw UpstreamError.fromProvider(502, {
                message: "Meshy did not report valid consumed credits",
            });
        }
        const buffer = await downloadMesh(task.model_urls.glb);
        assertGlb(buffer);
        return {
            buffer,
            contentType: "model/gltf-binary",
            trackingData: { usage: { completionImageTokens: credits / 20 } },
        };
    }
}

async function meshyFetch<T>(
    apiKey: string,
    suffix: string,
    body?: Record<string, unknown>,
): Promise<T> {
    try {
        const response = await fetch(`${ENDPOINT}${suffix}`, {
            method: body ? "POST" : "GET",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "User-Agent": `pollinations/${version}`,
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            redirect: "error",
        });
        if (!response.ok) {
            const status = [400, 403, 422, 429].includes(response.status)
                ? response.status
                : 502;
            throw UpstreamError.fromProvider(status, {
                message: `Meshy request failed (HTTP ${response.status})`,
            });
        }
        return await response.json<T>();
    } catch (error) {
        if (error instanceof UpstreamError) throw error;
        throw UpstreamError.fromProvider(502, {
            message: "Meshy request failed",
        });
    }
}
