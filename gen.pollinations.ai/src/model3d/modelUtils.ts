import { Buffer } from "node:buffer";
import { UpstreamError } from "@shared/error.ts";
import { readResponsePrefix } from "@shared/response-bytes.ts";
import { videoBody } from "../image/utils/videoBody.ts";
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

/**
 * Opens a finished mesh as a stream for storage. Only its first bytes are read
 * here, so an empty file, or a non-GLB with `glb`, still fails the attempt.
 */
export async function downloadMesh(url: string, { glb = false } = {}) {
    const response = await fetch(url);
    if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw UpstreamError.fromProvider(502, {
            message: `Failed to download generated 3D model (HTTP ${response.status})`,
        });
    }
    const head = Buffer.from(await readResponsePrefix(response.clone(), 20));
    const { stream, length } = videoBody(response, "3D");
    try {
        if (!head.length) {
            throw UpstreamError.fromProvider(502, {
                message: "3D provider returned an empty response",
            });
        }
        if (!glb) return { stream, length };
        // Without a content length, storage enforces the size the GLB declares.
        const size =
            length ?? (head.length < 12 ? head.length : head.readUInt32LE(8));
        assertGlb(head, size);
        return { stream, length: size };
    } catch (error) {
        void stream.cancel().catch(() => undefined);
        throw error;
    }
}

/** `buffer` may hold just the first 20 bytes of a file of `size` bytes. */
export function assertGlb(buffer: Buffer, size = buffer.length): void {
    if (
        buffer.length < 20 ||
        buffer.toString("ascii", 0, 4) !== "glTF" ||
        buffer.readUInt32LE(4) !== 2 ||
        buffer.readUInt32LE(8) !== size
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "3D provider returned an invalid GLB file",
        });
    }
}
