import { Buffer } from "node:buffer";
import { UpstreamError } from "@shared/error.ts";
import type { PricingInput } from "@shared/registry/cost-variants.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { FalError } from "./models/falClient.ts";
import { InferenceportError } from "./models/inferenceportClient.ts";
import type { Model3dParams } from "./params.ts";

export function toUpstreamError(
    err: unknown,
    fallbackMessage = "3D generation failed",
): UpstreamError {
    if (err instanceof UpstreamError) return err;
    if (err instanceof InferenceportError || err instanceof FalError) {
        return UpstreamError.fromProvider(err.status ?? 502, {
            message: err.message,
            responseBody: err.responseBody,
        });
    }
    const message = err instanceof Error ? err.message : String(err);
    return UpstreamError.fromProvider(500, {
        message: message || fallbackMessage,
    });
}

/**
 * A failure after the provider reported a charge still bills that charge,
 * so tracking settles it instead of releasing the hold at $0.
 */
export function chargedError(
    err: unknown,
    providerBilling: { units: number; unitCost: number } | undefined,
): UpstreamError {
    const error = toUpstreamError(err);
    if (!providerBilling?.units || error.billedUsage) return error;
    return new UpstreamError(error.status, {
        message: error.message,
        cause: err,
        upstreamStatus: error.upstreamStatus,
        responseBody: error.responseBody,
        errorCode: error.errorCode,
        billedUsage: { completionImageTokens: 1 },
        billedPricingInput: { providerBilling },
    });
}

/**
 * Run the steps after the provider reported its charge. If one fails, the
 * customer gets no result and pays nothing; the error carries the charge so
 * tracking records it as our cost.
 */
export async function absorbProviderCost<T>(
    usage: Usage,
    pricingInput: PricingInput | undefined,
    run: () => Promise<T>,
): Promise<T> {
    try {
        return await run();
    } catch (err) {
        const error = toUpstreamError(err);
        throw new UpstreamError(error.status, {
            ...error,
            message: error.message,
            cause: err,
            absorbedUsage: usage,
            billedPricingInput: pricingInput,
        });
    }
}

export function requireImages(params: Model3dParams, modelLabel: string): void {
    if (params.image.length === 0) {
        throw UpstreamError.fromProvider(400, {
            message: `${modelLabel} requires at least one reference image (image= param)`,
        });
    }
}

export function requirePrompt(prompt: string, modelLabel: string): void {
    if (!prompt.trim()) {
        throw UpstreamError.fromProvider(400, {
            message: `${modelLabel} requires a text prompt`,
        });
    }
}

export async function downloadMesh(url: string): Promise<Buffer> {
    const response = await fetch(url);
    if (!response.ok) {
        throw UpstreamError.fromProvider(502, {
            message: `Failed to download generated 3D model (HTTP ${response.status})`,
        });
    }
    return Buffer.from(await response.arrayBuffer());
}

export function assertGlb(buffer: Buffer): void {
    if (
        buffer.length < 20 ||
        buffer.toString("ascii", 0, 4) !== "glTF" ||
        buffer.readUInt32LE(4) !== 2 ||
        buffer.readUInt32LE(8) !== buffer.length
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "3D provider returned an invalid GLB file",
        });
    }
}
