import { UpstreamError } from "@shared/error.ts";
import { chatCompletionChoiceError } from "@shared/http/chat-completion-error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    openaiUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import type { CompletionUsage } from "@shared/schemas/openai.ts";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { UnofficialStatusCode } from "hono/utils/http-status";
import type { Env } from "@/env.ts";
import { withModelFallbackResponse } from "../fallback.ts";
import {
    type CreateModerationRequest,
    ModerationCategory,
} from "../schemas/moderations.ts";
import { syncTextEnvironment } from "../text/environment.js";
import { throwTextError } from "../text/errors.js";
import { generateChatAttempt } from "../text/handler.ts";
import type { ChatCompletion, ServiceError } from "../text/types.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";

// Qwen's broader labels (e.g. Unethical Acts) can flag an input without
// identifying any single OpenAI category.
type Category = (typeof ModerationCategory.options)[number];
const labels: Partial<Record<Category, string>> = {
    violence: "Violent",
    illicit: "Non-violent Illegal Acts",
    sexual: "Sexual Content or Sexual Acts",
    "self-harm": "Suicide & Self-Harm",
};

function moderationResult(completion: ChatCompletion) {
    const choice = completion.choices?.[0];
    const content = choice?.message?.content;
    const match =
        typeof content === "string" &&
        /^Safety: (Safe|Unsafe|Controversial)\r?\nCategories: ([^\r\n]+)$/.exec(
            content.trim(),
        );
    const failure = chatCompletionChoiceError(completion);
    if (
        failure ||
        choice?.finish_reason !== "stop" ||
        !match ||
        (match[1] === "Safe") !== (match[2] === "None")
    ) {
        throw new UpstreamError(502, {
            message: failure ?? "Invalid moderation verdict",
            requestUrl: completion.upstreamRequestUrl,
        });
    }

    const reported = match[2].split(/\s*,\s*/);
    const categories: Record<string, boolean> = {};
    const category_scores: Record<string, number> = {};
    const category_applied_input_types: Record<string, string[]> = {};
    for (const key of ModerationCategory.options) {
        const label = labels[key];
        categories[key] = label !== undefined && reported.includes(label);
        category_scores[key] = Number(categories[key]);
        category_applied_input_types[key] = label ? ["text"] : [];
    }
    return {
        flagged: match[1] !== "Safe",
        categories,
        category_scores,
        category_applied_input_types,
    };
}

export async function generateModerationResponse(c: Context<Env>) {
    const { input } = c.req.valid("json" as never) as CreateModerationRequest;
    syncTextEnvironment(c.env);
    return withModelFallbackResponse(
        c.var.model,
        async (candidate) => {
            const results = [];
            const usage: Usage = {};
            try {
                for (const content of Array.isArray(input) ? input : [input]) {
                    if (c.req.raw.signal.aborted)
                        throw new HTTPException(499 as UnofficialStatusCode);
                    const completion = await generateChatAttempt(
                        c,
                        {
                            model: candidate.id,
                            messages: [{ role: "user", content }],
                            temperature: 0,
                            max_tokens: 128,
                        },
                        candidate,
                    );
                    c.set("upstreamRequestUrl", completion.upstreamRequestUrl);
                    c.set("upstreamRequestId", completion.upstreamRequestId);
                    results.push(moderationResult(completion));
                    const delta = openaiUsageToUsage(
                        // generateChatAttempt validates non-streaming usage.
                        completion.usage as CompletionUsage,
                    );
                    for (const key of Object.keys(delta) as (keyof Usage)[]) {
                        usage[key] = (usage[key] ?? 0) + (delta[key] ?? 0);
                    }
                }
            } catch (error) {
                // As with embeddings, settle only the completed inputs.
                throwTextError(
                    error as ServiceError,
                    results.length ? { billedUsage: usage } : undefined,
                );
            }
            return Response.json(
                {
                    id: `modr-${crypto.randomUUID()}`,
                    model: candidate.id,
                    results,
                },
                { headers: buildUsageHeaders(candidate.id, usage) },
            );
        },
        c.var.track?.attempts,
        (candidate) => requireModelAttemptAccess(c, candidate),
    );
}
