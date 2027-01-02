import { UpstreamError } from "@shared/error.ts";
import { chatCompletionChoiceError } from "@shared/http/chat-completion-error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import {
    CONTENT_POLICY,
    GUARDRAILS_MODEL,
    guardrailReceipt,
    priceSafetyScan,
    SAFETY_MAX_TEXT_CHARS,
} from "@shared/registry/safety-pricing.ts";
import {
    buildUsageHeaders,
    openaiUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import type { CompletionUsage } from "@shared/schemas/openai.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { UnofficialStatusCode } from "hono/utils/http-status";
import type { Env } from "@/env.ts";
import {
    isRetryableFallbackError,
    withModelFallbackResponse,
} from "../fallback.ts";
import {
    type CreateModerationRequest,
    ModerationCategory,
} from "../schemas/moderations.ts";
import { syncTextEnvironment } from "../text/environment.js";
import { throwTextError } from "../text/errors.js";
import { generateChatAttempt } from "../text/handler.ts";
import type { ChatCompletion, ServiceError } from "../text/types.ts";
import {
    applyGuardrail,
    type BedrockResponse,
    resolveBedrockGuardrailEnv,
} from "../utils/bedrock-guardrail.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import { textAttemptCost } from "../utils/wallet-hold.ts";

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
    const result = emptyResult();
    result.flagged = match[1] !== "Safe";
    for (const key of ModerationCategory.options) {
        const label = labels[key];
        if (!label) continue;
        result.categories[key] = reported.includes(label);
        result.category_scores[key] = Number(result.categories[key]);
        result.category_applied_input_types[key] = ["text"];
    }
    return result;
}

function emptyResult() {
    const categories: Record<string, boolean> = {};
    const category_scores: Record<string, number> = {};
    const category_applied_input_types: Record<string, string[]> = {};
    for (const key of ModerationCategory.options) {
        categories[key] = false;
        category_scores[key] = 0;
        category_applied_input_types[key] = [];
    }
    return {
        flagged: false,
        categories,
        category_scores,
        category_applied_input_types,
    };
}

const guardrailCategories = new Map<string, Category>([
    ["HATE", "hate"],
    ["INSULTS", "harassment"],
    ["SEXUAL", "sexual"],
    ["VIOLENCE", "violence"],
    ["MISCONDUCT", "illicit"],
]);
const scores = { NONE: 0, LOW: 0.33, MEDIUM: 0.66, HIGH: 1 };

function guardrailResult(response: BedrockResponse) {
    const result = emptyResult();
    let assessed = false;
    for (const assessment of response.assessments ?? []) {
        for (const filter of assessment.contentPolicy?.filters ?? []) {
            const key = guardrailCategories.get(filter.type);
            if (!key) continue;
            const score = filter.confidence && scores[filter.confidence];
            if (
                typeof score !== "number" ||
                (filter.action !== "NONE" && filter.action !== "BLOCKED")
            )
                throw new Error("Invalid Guardrails filter");
            assessed = true;
            result.category_applied_input_types[key] = ["text"];
            result.category_scores[key] = Math.max(
                result.category_scores[key],
                score,
            );
            if (filter.detected || filter.action === "BLOCKED") {
                result.categories[key] = true;
                result.flagged = true;
            }
        }
    }
    if (!assessed) throw new Error("Missing Guardrails assessment");
    return result;
}

function moderationInputs(body: CreateModerationRequest) {
    return Array.isArray(body.input) ? body.input : [body.input];
}

export const moderationRequestCost = createMiddleware<Env>(async (c, next) => {
    const body = c.req.valid("json" as never) as CreateModerationRequest;
    c.set("attemptCost", ({ id, definition }) =>
        id === GUARDRAILS_MODEL
            ? moderationInputs(body).reduce(
                  (sum, text) =>
                      sum +
                      priceSafetyScan(CONTENT_POLICY.features, text.length)
                          .price,
                  0,
              )
            : textAttemptCost(definition, body),
    );
    await next();
});

export async function generateModerationResponse(c: Context<Env>) {
    const inputs = moderationInputs(
        c.req.valid("json" as never) as CreateModerationRequest,
    );
    syncTextEnvironment(c.env);
    return withModelFallbackResponse(
        c.var.model,
        async (candidate) => {
            const guardrails = candidate.id === GUARDRAILS_MODEL;
            const config =
                guardrails &&
                resolveBedrockGuardrailEnv(
                    c.env,
                    new Set(CONTENT_POLICY.features),
                );
            if (guardrails && !config)
                throw new HTTPException(503, {
                    message: "Safety service not configured",
                });
            if (
                config &&
                inputs.some((text) => text.length > SAFETY_MAX_TEXT_CHARS)
            )
                throw new HTTPException(400, {
                    message: `Guardrails accepts up to ${SAFETY_MAX_TEXT_CHARS} characters per input`,
                });
            const guardrail = { contentUnits: 0, cost: 0 };
            const results = [];
            const usage: Usage = {};
            try {
                for (const content of inputs) {
                    if (c.req.raw.signal.aborted)
                        throw new HTTPException(499 as UnofficialStatusCode);
                    if (config) {
                        const response = await applyGuardrail(
                            content,
                            "INPUT",
                            config,
                            "FULL",
                        );
                        const units = response.usage?.contentPolicyUnits;
                        if (!units || !Number.isSafeInteger(units) || units < 0)
                            throw new Error("Invalid Guardrails usage");
                        results.push(guardrailResult(response));
                        const receipt = guardrailReceipt(
                            content.length,
                            units,
                            response.usage?.sensitiveInformationPolicyUnits,
                        );
                        guardrail.contentUnits += receipt.contentUnits;
                        guardrail.cost += receipt.cost;
                        c.var.track.setPricingInput({ guardrail });
                        continue;
                    }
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
                if (config) {
                    const status = (
                        error as { $metadata?: { httpStatusCode?: number } }
                    )?.$metadata?.httpStatusCode;
                    if (!(error instanceof HTTPException))
                        c.var.log.error(
                            "Guardrails moderation failed ({name}, {status})",
                            {
                                name:
                                    error instanceof Error
                                        ? error.name
                                        : "unknown",
                                status,
                            },
                        );
                    throw UpstreamError.fromProvider(
                        error instanceof HTTPException
                            ? error.status
                            : status && status >= 400 && status < 600
                              ? status
                              : 502,
                        {
                            message: "Guardrails moderation failed",
                            billedUsage: results.length ? usage : undefined,
                        },
                    );
                }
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
        // A caller-listed retry would discard the completed inputs' charge.
        (error) =>
            !(error instanceof UpstreamError && error.billedUsage) &&
            isRetryableFallbackError(error),
    );
}
