import { UpstreamError } from "@shared/error.ts";
import { runFalJobResponse } from "../../model3d/models/falClient.ts";
import { toUpstreamError } from "../../model3d/modelUtils.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";

const KREA_ENDPOINT = "krea/v2/medium/text-to-image";
const KREA_TIMEOUT_MS = 120_000;
const KREA_ASPECT_RATIOS = [
    "1:1",
    "4:3",
    "3:2",
    "16:9",
    "2.35:1",
    "4:5",
    "2:3",
    "9:16",
] as const;

type KreaAspectRatio = (typeof KREA_ASPECT_RATIOS)[number];

const EXPLICIT_ASPECT_RATIOS: Partial<
    Record<NonNullable<ImageParams["aspectRatio"]>, KreaAspectRatio>
> = {
    "1:1": "1:1",
    "4:3": "4:3",
    "16:9": "16:9",
    "9:16": "9:16",
    "3:4": "4:5",
    "21:9": "2.35:1",
    "9:21": "9:16",
};

interface KreaResponse {
    images?: Array<{
        url?: string;
        content_type?: string;
    }>;
    seed?: number;
}

async function readJson<T>(
    response: Response,
    invalidMessage: string,
): Promise<T> {
    try {
        return (await response.json()) as T;
    } catch {
        throw UpstreamError.fromProvider(502, { message: invalidMessage });
    }
}

function remainingTime(deadline: number): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        throw UpstreamError.fromProvider(504, {
            message: "Krea generation timed out",
        });
    }
    return remaining;
}

export function resolveKreaAspectRatio(
    safeParams: ImageParams,
): KreaAspectRatio {
    const explicit = safeParams.aspectRatio
        ? EXPLICIT_ASPECT_RATIOS[safeParams.aspectRatio]
        : undefined;
    return (
        explicit ??
        closestRatioLogSpace(
            safeParams.width,
            safeParams.height,
            KREA_ASPECT_RATIOS,
        )
    );
}

export async function callKreaImageAPI(
    prompt: string,
    safeParams: ImageParams,
): Promise<ImageGenerationResult> {
    if (safeParams.image.length > 0) {
        throw UpstreamError.fromProvider(400, {
            message: "Krea does not accept image input",
        });
    }

    const apiKey = getImageEnv("FAL_KEY");
    if (!apiKey) {
        throw UpstreamError.fromProvider(500, {
            message: "Krea is not configured",
        });
    }

    const deadline = Date.now() + KREA_TIMEOUT_MS;
    const resultResponse = await runFalJobResponse(
        {
            endpoint: KREA_ENDPOINT,
            input: {
                prompt,
                aspect_ratio: resolveKreaAspectRatio(safeParams),
                creativity: "medium",
                seed: safeParams.seed,
            },
            timeoutMs: KREA_TIMEOUT_MS,
        },
        apiKey,
    ).catch((error) => {
        throw toUpstreamError(error, "Krea generation failed");
    });
    const result = await readJson<KreaResponse>(
        resultResponse,
        "Krea returned invalid JSON",
    );

    const image = result.images?.[0];
    if (!image?.url) {
        throw UpstreamError.fromProvider(502, {
            message: "Krea returned no image",
        });
    }

    const imageResponse = await fetchUpstream(image.url, {
        signal: AbortSignal.timeout(remainingTime(deadline)),
        errorLabel: "Failed to download Krea output",
    });

    return {
        buffer: Buffer.from(await imageResponse.arrayBuffer()),
        mimeType:
            image.content_type ||
            imageResponse.headers.get("content-type") ||
            undefined,
        trackingData: {
            actualModel: "krea/krea-2-medium",
            usage: { completionImageTokens: 1 },
        },
    };
}
