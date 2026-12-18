import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import debug from "debug";
import { tryGpuTunnel } from "../availableServers.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getGpuTokens, getImageEnv } from "../env.ts";
import { validBackupOrigin } from "../gpuBackup.ts";
import type { ImageParams } from "../params.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import {
    base64ToBuffer,
    downloadUserImage,
    readImageDimensions,
} from "../utils/imageDownload.ts";

const logOps = debug("pollinations:flux-klein:ops");
const logError = debug("pollinations:flux-klein:error");

let kleinVpc: Fetcher | undefined;
let kleinBackup: string | undefined;

const PNG_IEND = Buffer.from("0000000049454e44ae426082", "hex");

// A body cut off mid-stream still decodes as base64, so check the signature,
// dimensions and end marker before it is cached and billed as a success.
function isCompleteImage(buffer: Buffer): boolean {
    const mimeType = detectImageMimeType(buffer);
    if (!mimeType || !readImageDimensions(buffer, mimeType)) return false;
    if (mimeType === "image/png") return buffer.subarray(-12).equals(PNG_IEND);
    if (mimeType === "image/jpeg")
        return buffer.at(-2) === 0xff && buffer.at(-1) === 0xd9;
    return false;
}

export function setKleinVpcBinding(
    binding: Fetcher | undefined,
    backup?: string,
): void {
    kleinVpc = binding;
    kleinBackup =
        binding && backup && validBackupOrigin(backup) ? backup : undefined;
}

// Production uses the private Vast tunnel; other environments retain KLEIN_URL.
const getKleinGenerateUrl = (): string => {
    if (kleinVpc) {
        return "http://127.0.0.1:8000/generate";
    }
    const url = getImageEnv("KLEIN_URL");
    if (!url) {
        throw UpstreamError.fromProvider(500, {
            message: "KLEIN_URL is not configured",
        });
    }
    return `${url}/generate`;
};

/**
 * Calls the self-hosted Flux Klein 4B API. Production uses the Vast VPC binding.
 */
export const callFluxKleinAPI = async (
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> => {
    try {
        // Download and encode reference images if provided
        const downloads = await Promise.all(
            safeParams.image.map((url) => downloadUserImage(url)),
        );
        const imagesB64 = downloads.map(({ buffer }) =>
            buffer.toString("base64"),
        );

        const body: Record<string, unknown> = {
            prompts: [prompt],
            width: safeParams.width || 1024,
            height: safeParams.height || 1024,
            ...(safeParams.seed !== undefined && { seed: safeParams.seed }),
            ...(safeParams.guidance_scale !== undefined && {
                guidance_scale: safeParams.guidance_scale,
            }),
            ...(imagesB64.length > 0 && { images: imagesB64 }),
        };

        const headers: Record<string, string> = {
            "Content-Type": "application/json",
        };
        const backendToken = getGpuTokens()[0];
        if (backendToken) {
            headers["x-backend-token"] = backendToken;
        }

        const kleinUrl = getKleinGenerateUrl();
        const vpc = kleinVpc?.fetch.bind(kleinVpc);
        const init = { method: "POST", headers, body: JSON.stringify(body) };
        const errorLabel = "Klein API request failed";
        let response: Response;
        if (vpc && kleinBackup && backendToken) {
            // Klein has no pool heartbeat. Only a VPC failure permits a replay.
            const backupUrl = `${kleinBackup}/generate`;
            const options = { ...init, redirect: "manual" as const };
            const primary = await tryGpuTunnel("klein", kleinUrl, options, vpc);
            response = primary
                ? await ensureUpstreamOk(primary, kleinUrl)
                : await fetchUpstream(backupUrl, { ...options, errorLabel });
        } else {
            response = await fetchUpstream(
                kleinUrl,
                { ...init, errorLabel },
                vpc,
            );
        }

        const result = await response.json();
        const item = Array.isArray(result) ? result[0] : result;

        if (!item?.image) {
            throw UpstreamError.fromProvider(500, {
                message: "Klein API returned no image",
                requestUrl: new URL(kleinUrl),
            });
        }

        const imageBuffer = base64ToBuffer(item.image);
        if (!isCompleteImage(imageBuffer)) {
            throw UpstreamError.fromProvider(502, {
                message: "Klein API returned an invalid or incomplete image",
                requestUrl: new URL(kleinUrl),
            });
        }
        logOps("Klein generation complete, buffer size:", imageBuffer.length);

        return {
            buffer: imageBuffer,
            trackingData: {
                actualModel: "black-forest-labs/flux.2-klein-4b",
                usage: {
                    completionImageTokens: 1,
                    totalTokenCount: 1,
                },
            },
        };
    } catch (error) {
        logError("Error calling Flux Klein API");
        if (error instanceof UpstreamError) {
            throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Flux Klein API generation failed: ${message}`);
    }
};
