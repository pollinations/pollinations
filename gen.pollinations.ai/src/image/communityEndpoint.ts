import { Buffer } from "node:buffer";
import {
    communityImageEditsUrl,
    communityImageGenerationsUrl,
} from "@shared/community-endpoint-urls.ts";
import {
    COMMUNITY_ENDPOINT_TIMEOUT_MS,
    type CommunityEndpointRuntime,
    normalizeCommunityEndpointBearerToken,
} from "@shared/community-endpoints.ts";
import {
    assertCommunityImageUsage,
    communityVideoSeconds,
    firstCommunityImageBytes,
    firstCommunityVideoBytes,
} from "@shared/community-media.ts";
import { UpstreamError } from "@shared/error.ts";
import { detectImageMimeType } from "@shared/image-mime.ts";
import type { Usage } from "@shared/registry/registry.ts";
import {
    getOpenAIImageUsage,
    openaiImageUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import { decryptSecret } from "@shared/secret-encryption.ts";
import { detectVideoMimeType } from "@shared/video-mime.ts";
import { postUpstream, readUpstreamJson } from "../utils/upstream-response.ts";
import type { ImageGenerationResult } from "./createAndReturnImages.ts";
import type { VideoGenerationResult } from "./createAndReturnVideos.ts";
import type { ImageParams } from "./params.ts";
import {
    bufferToUint8Array,
    downloadUserImage,
} from "./utils/imageDownload.ts";

type CommunityImageParams = Omit<ImageParams, "model"> & { model: string };

export async function callCommunityImageEndpoint(
    endpoint: CommunityEndpointRuntime,
    prompt: string,
    safeParams: CommunityImageParams,
    secret: string,
): Promise<ImageGenerationResult> {
    // Managed agents are text-only, so an image endpoint is always external.
    if (endpoint.type !== "proxy") {
        throw new Error(
            `Community image endpoint '${endpoint.modelId}' is a managed agent`,
        );
    }
    const bearerToken = await decryptSecret(
        endpoint.bearerTokenCiphertext,
        secret,
    );
    const isEdit = safeParams.image.length > 0;
    const upstreamUrl = isEdit
        ? communityImageEditsUrl(endpoint.baseUrl)
        : communityImageGenerationsUrl(endpoint.baseUrl);
    const body = await postCommunityMediaJson(
        upstreamUrl,
        bearerToken,
        isEdit
            ? await imageEditFormData(endpoint, prompt, safeParams)
            : JSON.stringify({
                  model: endpoint.upstreamModel,
                  prompt,
                  n: 1,
                  size: `${safeParams.width}x${safeParams.height}`,
                  quality:
                      safeParams.quality === "hd" ? "high" : safeParams.quality,
                  ...(safeParams.transparent ||
                  safeParams.background === "transparent"
                      ? { background: "transparent", output_format: "png" }
                      : {}),
              }),
        "Community image endpoint",
    );

    const bytes = await firstCommunityImageBytes(body, endpoint.baseUrl);
    if (!bytes || !detectImageMimeType(bytes)) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Community image endpoint did not return a supported image",
        });
    }
    return {
        buffer: Buffer.from(bytes),
        trackingData: {
            usage: communityImageUsage(endpoint, body, prompt, safeParams),
        },
    };
}

type CommunityVideoParams = {
    duration?: number;
    image?: string[];
    reference_images?: string[];
    reference_videos?: string[];
    reference_audios?: string[];
};

export async function callCommunityVideoEndpoint(
    endpoint: CommunityEndpointRuntime,
    prompt: string,
    safeParams: CommunityVideoParams,
    secret: string,
): Promise<VideoGenerationResult> {
    if (endpoint.type !== "proxy") {
        throw new Error(
            `Community video endpoint '${endpoint.modelId}' is a managed agent`,
        );
    }
    const bearerToken = await decryptSecret(
        endpoint.bearerTokenCiphertext,
        secret,
    );
    const body = await postCommunityMediaJson(
        endpoint.baseUrl,
        bearerToken,
        JSON.stringify({
            prompt,
            duration: safeParams.duration,
            ...(safeParams.image?.length ? { image: safeParams.image } : {}),
            ...(safeParams.reference_images?.length
                ? { reference_images: safeParams.reference_images }
                : {}),
            ...(safeParams.reference_videos?.length
                ? { reference_videos: safeParams.reference_videos }
                : {}),
            ...(safeParams.reference_audios?.length
                ? { reference_audios: safeParams.reference_audios }
                : {}),
        }),
        "Community video endpoint",
    );
    const durationSeconds = communityVideoSeconds(body, safeParams.duration);
    const bytes = await firstCommunityVideoBytes(body, endpoint.baseUrl);
    const mimeType = bytes && detectVideoMimeType(bytes);
    if (!bytes || !mimeType) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Community video endpoint did not return a supported video",
        });
    }
    return {
        buffer: Buffer.from(bytes),
        mimeType,
        durationSeconds,
        trackingData: {
            actualModel: endpoint.modelId,
            usage: { completionVideoSeconds: durationSeconds },
        },
    };
}

async function imageEditFormData(
    endpoint: CommunityEndpointRuntime,
    prompt: string,
    safeParams: CommunityImageParams,
): Promise<FormData> {
    const formData = new FormData();
    formData.append("model", endpoint.upstreamModel);
    formData.append("prompt", prompt);
    formData.append("size", `${safeParams.width}x${safeParams.height}`);
    formData.append(
        "quality",
        safeParams.quality === "hd" ? "high" : safeParams.quality,
    );
    if (safeParams.transparent || safeParams.background === "transparent") {
        formData.append("background", "transparent");
        formData.append("output_format", "png");
    }

    const imageField = safeParams.image.length === 1 ? "image" : "image[]";
    for (const [index, imageUrl] of safeParams.image.entries()) {
        const { buffer, mimeType } = await downloadUserImage(
            imageUrl,
            AbortSignal.timeout(COMMUNITY_ENDPOINT_TIMEOUT_MS),
        );
        const extension = mimeType.split("/")[1];
        formData.append(
            imageField,
            new Blob([bufferToUint8Array(buffer)], { type: mimeType }),
            `image-${index + 1}.${extension}`,
        );
    }
    return formData;
}

// "tokens" endpoints registered with per-1M prices must keep returning the
// OpenAI image usage they were probed with — billing the owner-declared token
// rates against a made-up count would misprice the request, so a missing or
// empty usage block is a provider regression and fails the request. "request"
// endpoints always bill exactly one image at the fixed price.
function communityImageUsage(
    endpoint: CommunityEndpointRuntime,
    body: unknown,
    prompt: string,
    { width, height, image }: CommunityImageParams,
): Usage {
    if (endpoint.imagePricing !== "tokens") {
        return { completionImageTokens: 1 };
    }
    const openaiUsage = getOpenAIImageUsage(body);
    if (!openaiUsage) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Community image endpoint did not return OpenAI image token usage",
        });
    }
    const usage = openaiImageUsageToUsage(openaiUsage);
    if ((usage.completionImageTokens ?? 0) <= 0) {
        throw UpstreamError.fromProvider(502, {
            message:
                "Community image endpoint did not return billable image output tokens",
        });
    }
    assertCommunityImageUsage(openaiUsage, prompt, {
        width,
        height,
        imageCount: image.length,
    });
    return usage;
}

async function postCommunityMediaJson(
    url: string,
    bearerToken: string,
    body: string | FormData,
    label: string,
): Promise<unknown> {
    const response = await postUpstream(
        url,
        {
            headers: {
                Authorization: `Bearer ${normalizeCommunityEndpointBearerToken(
                    bearerToken,
                )}`,
                ...(typeof body === "string"
                    ? { "Content-Type": "application/json" }
                    : {}),
            },
            body,
        },
        label,
        true,
    );
    return readUpstreamJson(response, url, label);
}
