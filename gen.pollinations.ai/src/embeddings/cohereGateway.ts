import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { z } from "zod";
import type { CohereImageInput } from "./input.ts";

// Gateway fallbacks for Cohere Embed 5. Both serve Cohere's own deployment and
// return the same vectors as Azure for the same input type and dimensions.
const ENDPOINTS = {
    openrouter: "https://openrouter.ai/api/v1/embeddings",
    vercel: "https://ai-gateway.vercel.sh/v1/embeddings",
};

const responseSchema = z.object({
    id: z.string().optional(),
    data: z.array(
        z.object({
            embedding: z.array(z.number()),
            index: z.number().int(),
        }),
    ),
    usage: z.object({
        prompt_tokens: z.number().int().nonnegative(),
        prompt_tokens_details: z
            .object({
                text_tokens: z.number().int().nonnegative(),
                image_tokens: z.number().int().nonnegative(),
            })
            .optional(),
    }),
    providerMetadata: z
        .object({
            gateway: z.object({ generationId: z.string() }).partial(),
        })
        .partial()
        .optional(),
});

export async function callCohereGatewayEmbed(
    env: CloudflareBindings,
    provider: keyof typeof ENDPOINTS,
    modelId: string,
    input: string[] | CohereImageInput,
    dimensions: number | undefined,
    inputType: "document" | "query" = "document",
) {
    const image = Array.isArray(input) ? undefined : input;
    const apiKey =
        provider === "vercel" ? env.AI_GATEWAY_API_KEY : env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error(`${provider} API key is not configured`);

    const cohereInputType =
        inputType === "query" ? "search_query" : "search_document";
    const endpoint = ENDPOINTS[provider];
    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            model: modelId,
            input: image
                ? [
                      {
                          content: [
                              ...(image.text
                                  ? [{ type: "text", text: image.text }]
                                  : []),
                              {
                                  type: "image_url",
                                  image_url: { url: image.image },
                              },
                          ],
                      },
                  ]
                : input,
            ...(dimensions ? { dimensions } : {}),
            // Vercel ignores a top-level input_type and defaults to queries.
            // OpenRouter ignores truncate and keeps the first 128K tokens.
            ...(provider === "vercel"
                ? {
                      providerOptions: {
                          cohere: {
                              inputType: cohereInputType,
                              truncate: "NONE",
                          },
                      },
                  }
                : { input_type: cohereInputType }),
        }),
    }).catch((cause: unknown) => {
        // A status lets OpenRouter's fallbackOnStatuses gate see the failure.
        throw new UpstreamError(502, {
            message: `${provider} request failed`,
            requestUrl: new URL(endpoint),
            cause,
        });
    });
    await ensureUpstreamOk(response, endpoint);

    const parsed = responseSchema.safeParse(
        await response.json().catch(() => undefined),
    );
    const expected = image ? 1 : (input as string[]).length;
    if (
        !parsed.success ||
        !isComplete(parsed.data.data, expected, dimensions)
    ) {
        throw new UpstreamError(502, {
            message: `Invalid ${provider} Cohere embedding response`,
            requestUrl: new URL(endpoint),
        });
    }
    const { data, usage, id, providerMetadata } = parsed.data;
    return {
        vectors: data,
        usage: gatewayUsage(usage, image),
        requestId: id ?? providerMetadata?.gateway?.generationId,
    };
}

// One non-empty vector per input, each index once, all at the requested size.
function isComplete(
    data: { embedding: number[]; index: number }[],
    expected: number,
    dimensions: number | undefined,
): boolean {
    const size = dimensions ?? data[0]?.embedding.length;
    const indices = new Set(data.map((item) => item.index));
    return (
        data.length === expected &&
        indices.size === expected &&
        data.every(
            (item) =>
                item.index >= 0 &&
                item.index < expected &&
                item.embedding.length > 0 &&
                item.embedding.length === size,
        )
    );
}

// The gateways split text and image tokens only for mixed input; a single
// modality comes back as one prompt_tokens total.
function gatewayUsage(
    usage: z.infer<typeof responseSchema>["usage"],
    image: CohereImageInput | undefined,
): Usage {
    const details = usage.prompt_tokens_details;
    if (details) {
        if (
            details.text_tokens + details.image_tokens !==
            usage.prompt_tokens
        ) {
            throw new UpstreamError(502, {
                message: "Cohere gateway token split does not match its total",
            });
        }
        return {
            promptTextTokens: details.text_tokens,
            promptImageTokens: details.image_tokens,
        };
    }
    if (image?.text) {
        throw new UpstreamError(502, {
            message: "Cohere gateway response is missing the text/image split",
        });
    }
    return image
        ? { promptImageTokens: usage.prompt_tokens }
        : { promptTextTokens: usage.prompt_tokens };
}
