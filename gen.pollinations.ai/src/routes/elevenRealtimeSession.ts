import type { ElevenRealtimeCharge } from "@shared/registry/realtime-billing.ts";
import type { Usage } from "@shared/registry/registry.ts";
import { z } from "zod";

export const ELEVEN_REALTIME_MODELS: Record<string, string> = {
    "elevenlabs/eleven-realtime-v1-mini": "eleven_realtime_v1_mini",
    "elevenlabs/eleven-realtime-v1-max": "eleven_realtime_v1_max",
};

const SESSIONS_ENDPOINT = "https://api.elevenlabs.io/v1/convai/conversations/";
// Records are ready 3 to 6 s after a session closes. Settlement has 28 s after
// the caller leaves, so this keeps time for the debit and the deletion.
const RECORD_DEADLINE_MS = 15_000;
const RECORD_POLL_MS = 1000;
const REQUEST_TIMEOUT_MS = 3000;

const amount = z.number().nonnegative();
const tokens = z.object({ tokens: amount });
const quantity = z.object({ quantity: amount }).optional();

const SessionRecordSchema = z.object({
    // A session cut off by an error ends as failed and is charged too.
    status: z.enum(["done", "failed"]),
    metadata: z.object({
        charging: z.object({
            is_burst: z.boolean(),
            platform_price: amount,
            // Includes replies cut off before response.done reported them.
            llm_price: amount,
            llm_usage: z.object({
                initiated_generation: z.object({
                    model_usage: z.record(
                        z.string(),
                        z.object({
                            input: tokens,
                            input_cache_read: tokens,
                            input_cache_write: tokens,
                            output_total: tokens,
                        }),
                    ),
                }),
            }),
            platform_usage: z.object({
                category_usage: z.object({
                    realtime_audio: quantity,
                    text_message: quantity,
                }),
            }),
        }),
    }),
});

function sessionRequest(
    apiKey: string,
    sessionId: string,
    method: "GET" | "DELETE",
): Promise<Response> {
    return fetch(SESSIONS_ENDPOINT + encodeURIComponent(sessionId), {
        method,
        headers: { "xi-api-key": apiKey },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
}

export function parseSessionRecord(
    record: unknown,
): { usage: Usage; charge: ElevenRealtimeCharge } | undefined {
    const parsed = SessionRecordSchema.safeParse(record);
    if (!parsed.success) return undefined;
    const { charging } = parsed.data.metadata;
    const { realtime_audio, text_message } =
        charging.platform_usage.category_usage;
    const minutes = realtime_audio?.quantity ?? 0;
    const models = Object.values(
        charging.llm_usage.initiated_generation.model_usage,
    );
    const sum = (field: keyof (typeof models)[number]) =>
        models.reduce((total, model) => total + model[field].tokens, 0);
    return {
        usage: {
            promptTextTokens: sum("input"),
            promptCachedTokens: sum("input_cache_read"),
            promptCacheWriteTokens: sum("input_cache_write"),
            promptAudioSeconds: minutes * 60,
            completionTextTokens: sum("output_total"),
        },
        charge: {
            totalCost: charging.platform_price + charging.llm_price,
            textReplies: text_message?.quantity ?? 0,
            burstMinutes: charging.is_burst ? minutes : 0,
        },
    };
}

/**
 * Waits for a closed session's final charge. Null means ElevenLabs kept no
 * session, so it charged nothing: a charged one is visible from its first
 * input. Undefined means no final record arrived.
 */
export async function readSessionRecord(apiKey: string, sessionId: string) {
    const deadline = Date.now() + RECORD_DEADLINE_MS;
    let missing = 0;
    while (Date.now() < deadline) {
        try {
            const response = await sessionRequest(apiKey, sessionId, "GET");
            missing = response.status === 404 ? missing + 1 : 0;
            if (missing === 2) return null;
            const record = parseSessionRecord(await response.json());
            if (record) return record;
        } catch {
            // Not ready, timed out or refused: ask again until the deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, RECORD_POLL_MS));
    }
}

/**
 * Deletes the transcript and audio ElevenLabs keeps for a session. It must
 * follow the record: a session deleted while still processing comes back.
 */
export async function deleteSession(
    apiKey: string,
    sessionId: string,
): Promise<boolean> {
    try {
        return (await sessionRequest(apiKey, sessionId, "DELETE")).ok;
    } catch {
        return false;
    }
}
