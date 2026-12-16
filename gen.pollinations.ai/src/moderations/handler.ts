import { UpstreamError } from "@shared/error.ts";
import { chatCompletionChoiceError } from "@shared/http/chat-completion-error.ts";
import type { Usage } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    openaiUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { withModelFallbackResponse } from "../fallback.ts";
import type {
    CreateModerationRequest,
    CreateModerationResponse,
    ModerationCategory,
    ModerationResult,
} from "../schemas/moderations.ts";
import { MODERATION_CATEGORIES } from "../schemas/moderations.ts";
import { syncTextEnvironment } from "../text/environment.js";
import { throwTextError } from "../text/errors.js";
import { generateChatAttempt } from "../text/handler.ts";
import type { RequestData, ServiceError } from "../text/types.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";

const QWEN_CATEGORY_MAP: Record<string, ModerationCategory> = {
    violent: "violence",
    "non violent illegal acts": "illicit",
    "sexual content or sexual acts": "sexual",
    "suicide and self harm": "self-harm",
    "suicide self harm": "self-harm",
    "self harm": "self-harm",
};

function normalizeCategory(value: string): string {
    return value
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function unparseableVerdict(): UpstreamError {
    return new UpstreamError(502, {
        message: "Moderation model returned an unparseable verdict",
    });
}

function parseQwenGuardVerdict(content: string): ModerationResult {
    const lines = content.replace(/\r\n?/g, "\n").split("\n");
    let safety: "safe" | "unsafe" | "controversial" | undefined;
    let categoryLine: string | undefined;

    for (const rawLine of lines) {
        const line = rawLine
            .trim()
            .replace(/^[-*]\s+/, "")
            .replace(/^`+|`+$/g, "")
            .trim();
        if (!line || line.startsWith("```")) continue;

        const safetyMatch =
            /^safety\s*:\s*(safe|unsafe|controversial)\.?$/i.exec(line);
        if (safetyMatch) {
            if (safety) throw unparseableVerdict();
            safety = safetyMatch[1].toLowerCase() as
                | "safe"
                | "unsafe"
                | "controversial";
            continue;
        }

        const categoryMatch = /^categories\s*:\s*(.*)$/i.exec(line);
        if (categoryMatch) {
            if (categoryLine !== undefined) throw unparseableVerdict();
            categoryLine = categoryMatch[1];
        }
    }

    if (!safety) throw unparseableVerdict();

    const matched = new Set<ModerationCategory>();
    for (const raw of (categoryLine ?? "").split(/[,;]/)) {
        const key = normalizeCategory(raw.replace(/\.$/, ""));
        if (!key || key === "none") continue;
        const category = QWEN_CATEGORY_MAP[key];
        if (category) matched.add(category);
    }

    const categories = Object.fromEntries(
        MODERATION_CATEGORIES.map((category) => [
            category,
            matched.has(category),
        ]),
    ) as ModerationResult["categories"];
    const category_scores = Object.fromEntries(
        MODERATION_CATEGORIES.map((category) => [
            category,
            matched.has(category) ? 1 : 0,
        ]),
    ) as ModerationResult["category_scores"];

    return {
        flagged: safety !== "safe",
        categories,
        category_scores,
    };
}

function addUsage(target: Usage, source: Usage): void {
    for (const [key, value] of Object.entries(source) as [
        keyof Usage,
        number,
    ][]) {
        target[key] = (target[key] ?? 0) + value;
    }
}

export async function generateModerationResponse(
    c: Context<Env>,
): Promise<Response> {
    const request = c.req.valid("json" as never) as CreateModerationRequest;
    const inputs = Array.isArray(request.input)
        ? request.input
        : [request.input];

    syncTextEnvironment(c.env);
    return withModelFallbackResponse(
        c.var.model,
        async (candidate) => {
            const results: ModerationResult[] = [];
            const usage: Usage = {};

            for (const input of inputs) {
                const requestData: RequestData = {
                    model: candidate.id,
                    messages: [{ role: "user", content: input }],
                    temperature: 0,
                    max_tokens: 128,
                };
                const completion = await generateChatAttempt(
                    c,
                    requestData,
                    candidate,
                );
                const finishError = chatCompletionChoiceError(completion);
                if (finishError) {
                    throw new UpstreamError(502, {
                        message: finishError,
                        requestUrl: completion.upstreamRequestUrl,
                        responseBody: JSON.stringify({
                            choices: completion.choices,
                        }),
                    });
                }
                if (!completion.usage || typeof completion.usage !== "object") {
                    throw new UpstreamError(502, {
                        message: "Moderation model returned no token usage",
                        requestUrl: completion.upstreamRequestUrl,
                    });
                }
                addUsage(
                    usage,
                    openaiUsageToUsage(
                        completion.usage as Parameters<
                            typeof openaiUsageToUsage
                        >[0],
                    ),
                );

                const content = completion.choices?.[0]?.message?.content;
                if (typeof content !== "string" || content.trim() === "") {
                    throw new UpstreamError(502, {
                        message: "Moderation model returned an empty verdict",
                        requestUrl: completion.upstreamRequestUrl,
                    });
                }
                results.push(parseQwenGuardVerdict(content));
                c.set("upstreamRequestUrl", completion.upstreamRequestUrl);
                c.set("upstreamRequestId", completion.upstreamRequestId);
            }

            const body: CreateModerationResponse = {
                id: `modr-${crypto.randomUUID()}`,
                model: candidate.id,
                results,
            };
            return Response.json(body, {
                headers: buildUsageHeaders(candidate.id, usage),
            });
        },
        c.var.track?.attempts,
        (candidate) => requireModelAttemptAccess(c, candidate),
    ).catch((error: ServiceError) => throwTextError(error));
}
