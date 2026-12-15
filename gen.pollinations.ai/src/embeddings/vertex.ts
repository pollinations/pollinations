import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import googleCloudAuth from "@/text/auth/googleCloudAuth.ts";
import { EMBEDDING_UPSTREAM_TIMEOUT_MS } from "./limits.ts";
import type {
    GeminiEmbedResponse,
    GeminiModality,
    GeminiPart,
} from "./types.ts";

const VERTEX_LOCATION = "us";
const VERTEX_HOST = `aiplatform.${VERTEX_LOCATION}.rep.googleapis.com`;

const MODALITY_TO_USAGE_KEY: Record<GeminiModality, keyof Usage> = {
    TEXT: "promptTextTokens",
    IMAGE: "promptImageTokens",
    AUDIO: "promptAudioTokens",
    VIDEO: "promptVideoTokens",
};

export function syncGoogleEnvironment(env: CloudflareBindings): void {
    for (const key of [
        "GOOGLE_CLIENT_EMAIL",
        "GOOGLE_PRIVATE_KEY",
        "GOOGLE_PRIVATE_KEY_ID",
        "GOOGLE_PROJECT_ID",
    ] as const) {
        const value = env[key];
        if (typeof value === "string") process.env[key] = value;
    }
}

export function extractModalityUsage(result: GeminiEmbedResponse): Usage {
    const details = result.usageMetadata?.promptTokensDetails;
    if (!details?.length) {
        throw new Error(
            "Vertex embed response missing promptTokensDetails — cannot bill per modality",
        );
    }
    const usage: Usage = {};
    for (const { modality, tokenCount } of details) {
        if (
            typeof tokenCount !== "number" ||
            !Number.isSafeInteger(tokenCount) ||
            tokenCount < 0
        ) {
            throw new UpstreamError(502, {
                message:
                    "Vertex embed response is missing valid per-modality token counts",
            });
        }
        const key = modality && MODALITY_TO_USAGE_KEY[modality];
        if (!key) {
            throw UpstreamError.fromProvider(502, {
                message: `Vertex embed response returned unbillable modality "${modality}"`,
            });
        }
        usage[key] = (usage[key] ?? 0) + tokenCount;
    }
    return usage;
}

export async function callGeminiEmbed(
    modelId: string,
    parts: GeminiPart[],
    outputDimensionality?: number,
): Promise<GeminiEmbedResponse> {
    const projectId = process.env.GOOGLE_PROJECT_ID;
    if (!projectId) throw new Error("GOOGLE_PROJECT_ID not configured");
    const accessToken = await googleCloudAuth.getAccessToken();
    if (!accessToken) {
        throw new Error("Google Cloud authentication failed");
    }

    const url = `https://${VERTEX_HOST}/v1/projects/${projectId}/locations/${VERTEX_LOCATION}/publishers/google/models/${modelId}:embedContent`;
    const response = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            content: { parts },
            embedContentConfig: {
                ...(outputDimensionality && { outputDimensionality }),
            },
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(EMBEDDING_UPSTREAM_TIMEOUT_MS),
    }).catch((cause: unknown) => {
        throw new UpstreamError(502, {
            message: "Vertex embedding request failed",
            requestUrl: new URL(url),
            cause,
        });
    });
    await ensureUpstreamOk(response, url);
    return response.json() as Promise<GeminiEmbedResponse>;
}
