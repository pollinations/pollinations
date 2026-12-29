import { getLogger } from "@logtape/logtape";
import { POLLEN_BILLING_PRECISION } from "@shared/billing/precision.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { HonoRequest } from "hono";
import { publicChatChoice } from "../text/chat/public.ts";
import type { CompletionChoice } from "../text/types.ts";

// Chat accepts provider extensions. Unknown controls could explicitly buy
// thinking, suppress the answer, or request a separately useful result.
const plainChatFields = new Set([
    "model",
    "messages",
    "system",
    "stream",
    "stream_options",
    "seed",
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "repetition_penalty",
    "user",
    "metadata",
    "safe",
    "json",
]);

// Very small caller budgets can force a predictable empty result.
const MIN_REASONING_TOKENS = 128;

export function isPlainChat(request: HonoRequest): boolean {
    const body = request.valid(
        (request.method === "GET" ? "query" : "json") as never,
    ) as Record<string, unknown> | undefined;
    return (
        !!body &&
        Object.entries(body).every(([key, value]) => {
            if (value == null) return true;
            if (key === "max_tokens" || key === "max_completion_tokens")
                return (
                    typeof value === "number" && value >= MIN_REASONING_TOKENS
                );
            return plainChatFields.has(key);
        })
    );
}

export function reasoningOnlyUsage(usage: Usage): boolean {
    return (
        (usage.completionReasoningTokens ?? 0) >= MIN_REASONING_TOKENS &&
        !Object.entries(usage).some(
            ([key, value]) =>
                key.startsWith("completion") &&
                key !== "completionReasoningTokens" &&
                value !== 0,
        )
    );
}

// Only known Chat envelope fields may accompany an empty answer. Providers
// can return useful output outside choices, including citations and images.
const envelopeFields = new Set([
    "id",
    "model",
    "object",
    "created",
    "choices",
    "usage",
    "system_fingerprint",
    "service_tier",
    "prompt_filter_results",
    "obfuscation",
    "routing",
    "provider",
]);

export function hasOnlyChatEnvelope(event: Record<string, unknown>): boolean {
    return Object.entries(event).every(
        ([key, value]) =>
            envelopeFields.has(key) ||
            key.startsWith("payg_") ||
            value == null ||
            value === "" ||
            (Array.isArray(value) && value.length === 0),
    );
}

// A reasoning trace doesn't count as an answer for diagnostics, but it does
// count as delivered output for billing. Reject unknown nonempty fields too.
export function emptyChatChoice(
    choice: CompletionChoice,
    plainTextResponse: boolean,
): boolean {
    for (const [key, value] of Object.entries(publicChatChoice(choice))) {
        if (
            value == null ||
            key === "index" ||
            key === "finish_reason" ||
            key === "native_finish_reason" ||
            key === "content_filter_results"
        )
            continue;
        if (key !== "message" && key !== "delta") return false;
        if (typeof value !== "object") return false;
        for (const [field, part] of Object.entries(value)) {
            // /text drops reasoning when it returns an empty content string.
            // A null content field can instead expose the whole message as JSON.
            if (
                plainTextResponse &&
                choice.message?.content === "" &&
                key === "message" &&
                (field === "reasoning_content" || field === "reasoning")
            )
                continue;
            if (
                field === "role" ||
                part == null ||
                part === "" ||
                (Array.isArray(part) && part.length === 0)
            )
                continue;
            return false;
        }
    }
    return true;
}

const UNIT = 10 ** POLLEN_BILLING_PRECISION;
const ACCOUNT_LIMIT = 0.1 * UNIT;
const GLOBAL_LIMIT = 10 * UNIT;

// D1 serializes this conditional write and its spend trigger together.
// Changing API key or wallet doesn't change the account allowance.
export async function claimEmptyAnswerWaiver(
    db: DrizzleD1Database,
    userId: string,
    holdId: string,
    cost: number,
    price: number,
): Promise<boolean> {
    const units = Math.round(Math.max(cost, price) * UNIT);
    if (!(cost > 0 && price > 0 && units > 0 && units <= ACCOUNT_LIMIT))
        return false;
    try {
        const granted = await db.get(sql`
            INSERT INTO empty_answer_waiver (hold_id, day, user_id, units)
            SELECT id, date('now'), user_id, ${units} FROM wallet_hold
            WHERE id = ${holdId} AND user_id = ${userId}
              AND COALESCE((SELECT units FROM empty_answer_spend
                            WHERE day = date('now')), 0) + ${units} <= ${GLOBAL_LIMIT}
              AND (SELECT COUNT(*) < 3 AND COALESCE(SUM(units), 0) + ${units} <= ${ACCOUNT_LIMIT}
                   FROM empty_answer_waiver WHERE day = date('now') AND user_id = ${userId})
            ON CONFLICT(hold_id) DO NOTHING RETURNING hold_id`);
        return !!granted;
    } catch {
        // A lost reply can follow a committed write. Confirm this exact hold
        // before charging, without attempting to spend the allowance again.
        const committed = await db
            .get(sql`
            SELECT hold_id FROM empty_answer_waiver
            WHERE hold_id = ${holdId} AND user_id = ${userId} AND units = ${units}
        `)
            .catch(() => undefined);
        if (committed) return true;
        getLogger(["gen", "billing"]).warn(
            "Empty answer allowance unavailable, charging normally",
        );
        return false;
    }
}
