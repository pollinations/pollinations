import { UpstreamError } from "@shared/error.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { assertFalQueueUrl } from "../utils/falQueueUrl.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";

const KREA_ENDPOINT = "https://queue.fal.run/krea/v2/medium/text-to-image";
const KREA_TIMEOUT_MS = 120_000;
const KREA_POLL_INTERVAL_MS = 1_000;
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

interface KreaQueueSubmission {
    status_url?: string;
    response_url?: string;
}

interface KreaQueueStatus {
    status?: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
    error?: string;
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
    const submissionResponse = await fetchUpstream(KREA_ENDPOINT, {
        method: "POST",
        headers: {
            Authorization: `Key ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            prompt,
            aspect_ratio: resolveKreaAspectRatio(safeParams),
            creativity: "medium",
            seed: safeParams.seed,
        }),
        signal: AbortSignal.timeout(remainingTime(deadline)),
        errorLabel: "Krea submission failed",
    });
    const submission = await readJson<KreaQueueSubmission>(
        submissionResponse,
        "Krea returned an invalid submission",
    );
    if (!submission.status_url || !submission.response_url) {
        throw UpstreamError.fromProvider(502, {
            message: "Krea returned an invalid submission",
        });
    }
    assertFalQueueUrl(submission.status_url, "Krea");
    assertFalQueueUrl(submission.response_url, "Krea");

    while (true) {
        const statusResponse = await fetchUpstream(submission.status_url, {
            headers: { Authorization: `Key ${apiKey}` },
            redirect: "manual",
            signal: AbortSignal.timeout(remainingTime(deadline)),
            errorLabel: "Krea status check failed",
        });
        const status = await readJson<KreaQueueStatus>(
            statusResponse,
            "Krea returned an invalid status",
        );
        if (status.status === "COMPLETED") break;
        if (status.status === "FAILED") {
            throw UpstreamError.fromProvider(502, {
                message: status.error || "Krea generation failed",
            });
        }
        if (status.status !== "IN_QUEUE" && status.status !== "IN_PROGRESS") {
            throw UpstreamError.fromProvider(502, {
                message: "Krea returned an invalid status",
            });
        }
        await sleep(Math.min(KREA_POLL_INTERVAL_MS, remainingTime(deadline)));
    }

    const resultResponse = await fetchUpstream(submission.response_url, {
        headers: { Authorization: `Key ${apiKey}` },
        redirect: "manual",
        signal: AbortSignal.timeout(remainingTime(deadline)),
        errorLabel: "Krea result fetch failed",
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
