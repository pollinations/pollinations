import { assertCommunityEmbeddingTokens } from "@shared/community-media.ts";
import { UpstreamError, upstreamRequestId } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { getOpenAIEmbeddingUsage } from "@shared/registry/usage-headers.ts";
import { z } from "zod";
import { postUpstream, readUpstreamJson } from "../utils/upstream-response.ts";

export type OpenAIEmbeddingResponse = {
    object: "list";
    data: { object: "embedding"; embedding: number[]; index: number }[];
    model?: string;
    usage?: {
        prompt_tokens?: number;
        total_tokens?: number;
    };
    /** Not from the body: the provider's ID for the call, for tracking. */
    upstreamRequestId?: string;
};

const EmbeddingDataSchema = z.object({
    data: z.array(
        z.object({
            embedding: z.array(z.number()).min(1),
            index: z.number().int(),
        }),
    ),
});

/**
 * One `/v1/embeddings` call for first-party providers and community rows.
 * Floats are always requested; the caller encodes base64 itself. `untrusted`
 * (community rows) adds the ceiling on self-reported usage.
 */
export async function callOpenAICompatibleEmbed(opts: {
    url: string;
    headers: Record<string, string>;
    model: string;
    input: string[];
    dimensions?: number;
    untrusted?: boolean;
}): Promise<{
    data: { embedding: number[]; index: number }[];
    usage: Usage;
    upstreamRequestId?: string;
}> {
    const { url, input, dimensions } = opts;
    const response = await postUpstream(
        url,
        {
            headers: { ...opts.headers, "content-type": "application/json" },
            body: JSON.stringify({
                model: opts.model,
                input,
                // The shape the community registration probe verified; some
                // endpoints default to base64.
                ...(opts.untrusted ? { encoding_format: "float" } : {}),
                ...(dimensions ? { dimensions } : {}),
            }),
        },
        "Embedding endpoint",
        opts.untrusted,
    );
    const body = await readUpstreamJson(response, url, "Embedding endpoint");

    const parsed = EmbeddingDataSchema.safeParse(body);
    const data = parsed.success
        ? [...parsed.data.data].sort((a, b) => a.index - b.index)
        : [];
    if (
        data.length !== input.length ||
        data.some(
            (item, index) =>
                item.index !== index ||
                (dimensions && item.embedding.length !== dimensions),
        )
    ) {
        throw invalidResponse(url, "returned invalid embedding data");
    }

    // Community endpoints must report matching prompt and total tokens;
    // regular providers keep the prompt_tokens-only contract.
    const promptTokens = opts.untrusted
        ? getOpenAIEmbeddingUsage(body)?.prompt_tokens
        : (body as { usage?: { prompt_tokens?: unknown } }).usage
              ?.prompt_tokens;
    if (typeof promptTokens !== "number" || !(promptTokens > 0)) {
        throw invalidResponse(
            url,
            "did not return positive prompt token usage required for billing",
        );
    }
    if (opts.untrusted) assertCommunityEmbeddingTokens(input, promptTokens);

    return {
        data,
        usage: { promptTextTokens: promptTokens },
        upstreamRequestId: upstreamRequestId(response.headers),
    };
}

function invalidResponse(url: string, problem: string): UpstreamError {
    return new UpstreamError(502, {
        message: `Embedding endpoint ${problem}`,
        requestUrl: new URL(url),
    });
}
