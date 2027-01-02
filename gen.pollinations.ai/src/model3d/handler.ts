import { UpstreamError } from "@shared/error.ts";
import { IMMUTABLE_CACHE_CONTROL } from "@shared/http/cache-control.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { Env } from "@/env.ts";
import { withModelFallbackResponse } from "../fallback.ts";
import { quoteMediaRequest } from "../image/quote.ts";
import { bufferToUint8Array } from "../image/utils/imageDownload.ts";
import { buildTrackingHeaders } from "../image/utils/trackingHeaders.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import {
    createAndReturnModel3d,
    type Model3dGenerationResult,
} from "./createAndReturnModel3d.ts";
import { syncModel3dEnvironment } from "./env.ts";
import { type Model3dParams, Model3dParamsSchema } from "./params.ts";

type Model3dContext = Context<Env>;

/**
 * Sizes each 3D attempt's hold from its model and options (such as Trellis 2
 * resolution). Invalid options still reach the handler to report.
 */
export const model3dRequestCost = createMiddleware<Env>(async (c, next) => {
    const quote = (resolved: string, definition: ModelDefinition) => {
        try {
            const body =
                c.req.method === "POST"
                    ? (c.req.valid("json" as never) as Record<string, unknown>)
                    : {};
            const safeParams = parseModel3dParams(c, body);
            return quoteMediaRequest(resolved, definition, safeParams);
        } catch {
            return undefined;
        }
    };
    c.set(
        "attemptCost",
        ({ id, definition }) => definition && quote(id, definition),
    );
    await next();
});

export async function generate3dResponse(
    c: Model3dContext,
    prompt: string,
    body: Record<string, unknown> = {},
): Promise<Response> {
    syncModel3dEnvironment(c.env);
    const originalPrompt = prompt || "";
    const safeParams = parseModel3dParams(c, body);
    c.var.track.setPricingInput({ resolution: safeParams.resolution });

    try {
        return await withModelFallbackResponse(
            c.var.model,
            async (candidate) => {
                const params = { ...safeParams, model: candidate.id };
                const result = await createAndReturnModel3d(
                    originalPrompt,
                    params,
                    c,
                );
                const headers = mediaHeaders(originalPrompt, params, result);
                if ("stream" in result) {
                    if (!c.var.generationExecution) {
                        await result.stream.cancel();
                        throw new UpstreamError(503, {
                            message: "Generation coordination is unavailable.",
                        });
                    }
                    c.set("generationMediaStream", {
                        body: result.stream,
                        length: result.length,
                    });
                    return new Response(null, { headers });
                }
                assertNonEmptyMedia(result);
                return new Response(bufferToUint8Array(result.buffer), {
                    headers,
                });
            },
            c.var.track?.attempts,
            (candidate) => requireModelAttemptAccess(c, candidate),
        );
    } catch (error) {
        throw3dError(error);
    }
}

export async function handle3dPrompt(
    c: Model3dContext,
    prompt: string,
): Promise<Response> {
    const body =
        c.req.method === "POST"
            ? (c.req.valid("json" as never) as Record<string, unknown>)
            : {};
    return generate3dResponse(c, prompt, body);
}

export function parseModel3dParams(
    c: Model3dContext,
    body: Record<string, unknown>,
): Model3dParams {
    const queryParams = Object.fromEntries(new URL(c.req.url).searchParams);
    const mergedParams = {
        ...queryParams,
        ...body,
        model: c.var.model.resolved,
    };
    delete (mergedParams as Record<string, unknown>).prompt;
    delete (mergedParams as Record<string, unknown>).key;

    const parseResult = Model3dParamsSchema.safeParse(mergedParams);
    if (!parseResult.success) {
        throw new UpstreamError(400, {
            message: `Invalid parameters: ${parseResult.error.issues[0]?.message || "validation failed"}`,
            cause: parseResult.error.issues,
        });
    }
    return parseResult.data;
}

export function assertNonEmptyMedia(result: Model3dGenerationResult): void {
    if (!result.buffer || result.buffer.length === 0) {
        throw UpstreamError.fromProvider(502, {
            message: "3D provider returned an empty response",
        });
    }
}

function contentDisposition(prompt: string, contentType: string): string {
    const baseFilename = prompt
        .slice(0, 100)
        .replace(/[^a-z0-9\s-]/gi, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .toLowerCase();
    const filename = baseFilename || "generated-model";
    if (contentType === "model/ply") {
        return `inline; filename="${filename}.ply"`;
    }
    return `inline; filename="${filename}.glb"`;
}

export function mediaHeaders(
    prompt: string,
    safeParams: Model3dParams,
    result: Pick<Model3dGenerationResult, "contentType" | "trackingData">,
): Headers {
    const headers = new Headers({
        "Content-Type": result.contentType,
        "Cache-Control": IMMUTABLE_CACHE_CONTROL,
    });
    headers.set(
        "Content-Disposition",
        contentDisposition(prompt, result.contentType),
    );

    const modelUsed = result.trackingData?.actualModel || safeParams.model;
    const usage = result.trackingData?.usage || { completionImageTokens: 1 };
    const trackingHeaders = buildTrackingHeaders(modelUsed, {
        ...result.trackingData,
        usage,
    });
    for (const [key, value] of Object.entries(trackingHeaders)) {
        headers.set(key, value);
    }

    return headers;
}

export function throw3dError(error: unknown): never {
    if (error instanceof HTTPException) throw error;

    const message = error instanceof Error ? error.message : String(error);
    throw new UpstreamError(500, {
        message: message || "3D model generation failed",
        cause: error,
    });
}
