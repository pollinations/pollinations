import { getLogger } from "@logtape/logtape";
import {
    isPrepaidKey,
    PREPAID_KEY_REFUSAL,
} from "@shared/auth/api-key-metadata.ts";
import { getUserBalance, payerBucketToMeter } from "@shared/billing/balance.ts";
import { UNSIZED_HOLD } from "@shared/billing/hold-limits.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    handleBalanceDeduction,
    type MarkupResolution,
    paidBalanceBeforeCharge,
} from "@shared/billing/track-helpers.ts";
import {
    HOLD_TTL_SECONDS,
    raiseWalletHold,
    releaseWalletHold,
    renewWalletHold,
} from "@shared/billing/wallet-holds.ts";
import { noteDisconnect } from "@shared/caller-disconnect.ts";
import {
    bytesToHex,
    getRealClientIp,
    hashIp,
    stripIPv4MappedPrefix,
    truncateIpToSubnet,
} from "@shared/client-ip.ts";
import { withD1DisconnectDeadline, withoutD1Retry } from "@shared/d1-calls.ts";
import {
    ensureUpstreamOk,
    UpstreamError,
    upstreamRequestId,
} from "@shared/error.ts";
import { sendToTinybird } from "@shared/events.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import {
    REALTIME_SERVICES,
    type RealtimeModelName,
} from "@shared/registry/realtime.ts";
import type { ElevenRealtimeCharge } from "@shared/registry/realtime-billing.ts";
import {
    type BillingAdjustment,
    type CostDefinition,
    calculateUsageBilling,
    getPriceDefinitionForModel,
    type ModelDefinition,
    type PriceDefinition,
    type Usage,
    type UsageCost,
    type UsagePrice,
    type UsageType,
} from "@shared/registry/registry.ts";
import {
    priceToEventParams,
    type TinybirdEvent,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import { getRoutePath } from "@shared/util.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Env } from "@/env.ts";
import {
    reduceAdjustmentsToEventFields,
    requestIdentity,
    type UserData,
} from "@/middleware/track.ts";
import { RealtimeUsageSchema } from "@/schemas/realtime.ts";
import { generateRandomId } from "@/util.ts";
import {
    requireGenerationAccess,
    requirePaidFallbackAccess,
    requiresPaidBalance,
} from "@/utils/generation-access.ts";
import { fallbackCandidates, withModelFallback } from "../fallback.ts";
import { enforceModelRateLimit } from "../utils/model-rate-limit.ts";
import {
    releaseFunds,
    reserveFunds,
    reserveKeyBudget,
    type WalletHold,
} from "../utils/wallet-hold.ts";
import {
    deleteSession,
    ELEVEN_REALTIME_MODELS,
    readSessionRecord,
} from "./elevenRealtimeSession.ts";
import {
    GEMINI_LIVE,
    GEMINI_TRANSCRIBE,
    proxyGeminiLive,
} from "./geminiLiveSocket.ts";

type AzureRealtimeApiKey =
    | "AZURE_MYCELI_PROD_EASTUS2_API_KEY"
    | "AZURE_MYCELI_PROD_SWEDEN_API_KEY";

// Deployment names are independent of the public model ids. Mini is in East
// US 2 because Azure's Sweden Central control plane accepts the deployment but
// its Realtime data plane currently rejects the exact model.
const REALTIME_ROUTES = {
    "openai/gpt-realtime-2.1": {
        endpoint:
            "https://myceli-prod-swedencentral.openai.azure.com/openai/v1/realtime",
        deployment: "gpt-realtime-2-1",
        apiKeyEnv: "AZURE_MYCELI_PROD_SWEDEN_API_KEY",
    },
    "openai/gpt-realtime-2.1-mini": {
        endpoint:
            "https://myceli-prod-eastus2.openai.azure.com/openai/v1/realtime",
        deployment: "gpt-realtime-2-1-mini",
        apiKeyEnv: "AZURE_MYCELI_PROD_EASTUS2_API_KEY",
    },
    "openai/gpt-live-transcribe": {
        endpoint:
            "https://myceli-prod-swedencentral.openai.azure.com/openai/v1/realtime",
        deployment: "test-gpt-live-transcribe",
        apiKeyEnv: "AZURE_MYCELI_PROD_SWEDEN_API_KEY",
        intent: "transcription",
    },
    // GPT-Live speaks its own protocol at /live/sessions, not Realtime's.
    "openai/gpt-live-1.2": {
        endpoint:
            "https://myceli-prod-swedencentral.openai.azure.com/openai/v1/live/sessions",
        deployment: "gpt-live-1-2",
        apiKeyEnv: "AZURE_MYCELI_PROD_SWEDEN_API_KEY",
        live: true,
    },
} satisfies Record<
    string,
    {
        endpoint: string;
        deployment: string;
        apiKeyEnv: AzureRealtimeApiKey;
        intent?: "transcription";
        live?: true;
    }
>;
type AzureRealtimeModelName = keyof typeof REALTIME_ROUTES;
const UNSUPPORTED_TRANSCRIPTION_MESSAGE =
    "Realtime input transcription is not supported yet.";
type WebSocketResponse = Response & { webSocket?: WebSocket };
type WebSocketResponseInit = ResponseInit & { webSocket?: WebSocket };
type RealtimeDeduction = Awaited<ReturnType<typeof handleBalanceDeduction>>;
type RealtimeCacheUsage = {
    audioTokens: number;
    imageTokens: number;
};
type RealtimeBillingContext = {
    servingRoute?: { id: string; definition: ModelDefinition };
    /** The provider's own ID for the session's connection. */
    upstreamRequestId?: string;
    // Spread verbatim into the event, so an identity column added to UserData
    // reaches a realtime row without touching this file.
    identity: UserData & { userId: string };
    apiKeyPollenBalance?: number | null;
    questPollenOnly?: boolean;
    byopClientKeyId?: string | null;
    modelRequested: string;
    resolvedModelRequested: string;
    modelDefinition: ModelDefinition;
    modelCostDefinition: CostDefinition;
    modelPriceDefinition: PriceDefinition;
    requestId: string;
    requestPath: string;
    environment: string;
    ipSubnet?: string;
    ipHash?: string;
    sessionStartTime: Date;
    usage: Usage;
    cacheUsage: RealtimeCacheUsage;
    missingCacheDetailsWarned: boolean;
    settlementInFlight: boolean;
    settlementAttempts: number;
    settled: boolean;
    deduction?: RealtimeDeduction;
    deductionAttempted: boolean;
    walletHold?: WalletHold & { renewedAt: number };
    funding: boolean;
    /** The hold raise in flight; settlement waits for it. */
    funded?: Promise<void>;
    /** Ends the session when its hold cannot grow; set by each adapter. */
    stop?: () => void;
    elevenRealtime?: ElevenRealtimeCharge;
    /**
     * Replaces measured usage with the provider's final record; runs once.
     * False when there is none yet and a Durable Object settles instead.
     */
    finalize?: () => Promise<boolean>;
    /** Removes what the provider stored, once the session is settled. */
    cleanup?: () => Promise<void>;
    /** A Durable Object settles the hold if this Worker does not. */
    recoverable?: boolean;
    /** When ElevenLabs' paid time started. */
    paidSince?: Date;
};
/** What settles an ElevenLabs session without the Worker that served it. */
export type SavedElevenSession = Omit<
    RealtimeBillingContext,
    "modelDefinition" | "funded" | "stop" | "finalize" | "cleanup"
> & {
    /** Counts the Worker's saves, so a late one cannot replace a newer one. */
    saves: number;
    /** Its hold is settled, from the final record or an estimate. */
    billed?: boolean;
    /**
     * Its final record was read, so a deletion lasts. Until it is billed, the
     * usage and charge saved here are that record's.
     */
    final?: boolean;
};
type SettlementContext = Parameters<typeof releaseFunds>[0];

async function createSafetyIdentifier(
    userId: string,
    secret: string,
): Promise<string> {
    const data = new TextEncoder().encode(`${secret}:${userId}`);
    return bytesToHex(await crypto.subtle.digest("SHA-256", data));
}

async function connectOpenAIRealtime(
    c: Context<Env>,
    userId: string,
    model: AzureRealtimeModelName,
    direct: boolean,
): Promise<{ socket: WebSocket; deployment: string; requestId?: string }> {
    const route = REALTIME_ROUTES[model];
    const apiKey = c.env[direct ? "OPENAI_API_KEY" : route.apiKeyEnv];
    if (!apiKey) {
        throw new HTTPException(503, {
            message: `${direct ? "OpenAI" : "Azure"} realtime provider is not configured.`,
        });
    }

    const deployment = direct
        ? model.slice("openai/".length)
        : route.deployment;
    const live = "live" in route;
    const endpoint = new URL(
        direct
            ? `https://api.openai.com/v1/${live ? "live/sessions" : "realtime"}`
            : route.endpoint,
    );
    // A Live session names its model in session.start instead.
    if ("intent" in route) {
        endpoint.searchParams.set("intent", route.intent);
    } else if (!live) {
        endpoint.searchParams.set("model", deployment);
    }
    const response = await connectRealtime(endpoint.toString(), {
        headers: {
            ...(direct
                ? { Authorization: `Bearer ${apiKey}` }
                : { "api-key": apiKey }),
            "OpenAI-Safety-Identifier": await createSafetyIdentifier(
                userId,
                c.env.BETTER_AUTH_SECRET,
            ),
            "Upgrade": "websocket",
        },
    });

    const upstreamSocket = response.webSocket;
    if (upstreamSocket) {
        upstreamSocket.binaryType = "arraybuffer";
        return {
            socket: upstreamSocket,
            deployment,
            requestId: upstreamRequestId(response.headers),
        };
    }

    await ensureUpstreamOk(response, endpoint);
    throw new UpstreamError(502, {
        message: "Realtime provider returned no WebSocket.",
    });
}

async function connectElevenRealtime(
    c: Context<Env>,
    deployment: string,
): Promise<{ socket: WebSocket; deployment: string; requestId?: string }> {
    const apiKey = c.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
        throw new HTTPException(503, {
            message: "ElevenLabs realtime provider is not configured.",
        });
    }
    const endpoint = new URL("https://api.elevenlabs.io/v1/convai/realtime");
    const response = await connectRealtime(endpoint.toString(), {
        headers: { "xi-api-key": apiKey, "Upgrade": "websocket" },
    });
    if (response.webSocket) return { socket: response.webSocket, deployment };
    // The message can describe our ElevenLabs account, so nobody gets it.
    const detail = asRecord(
        asRecord(await response.json().catch(() => null)).detail,
    );
    const label = (value: unknown) =>
        typeof value === "string" && /^[\w-]{1,64}$/.test(value)
            ? value
            : "unknown";
    c.get("log")
        .getChild("realtime")
        .error(
            "ElevenLabs refused a realtime session: status={status} code={code} request={request}",
            {
                status: response.status,
                code: label(detail.code),
                request: label(detail.request_id),
            },
        );
    throw new UpstreamError(502, {
        message: "The realtime provider refused the connection. Try again.",
    });
}

const SCRIBE_REALTIME_ENDPOINT =
    "https://api.elevenlabs.io/v1/speech-to-text/realtime";

type ScribeAudioFormat = "pcm_24000" | "ulaw_8000";
type ScribeRealtimeConfig = {
    audioFormat: ScribeAudioFormat;
    commitStrategy: "manual" | "vad";
    languageCode?: string;
    secondaryLanguages?: string[];
    vadThreshold?: number;
    vadSilenceThresholdSecs?: number;
    prompt?: string;
};

const DEFAULT_SCRIBE_CONFIG: ScribeRealtimeConfig = {
    audioFormat: "pcm_24000",
    commitStrategy: "manual",
};

const SCRIBE_BYTES_PER_SECOND: Record<ScribeAudioFormat, number> = {
    pcm_24000: 48_000,
    ulaw_8000: 8000,
};

function buildScribeRealtimeUrl(
    config: ScribeRealtimeConfig,
    model: string,
): string {
    const url = new URL(SCRIBE_REALTIME_ENDPOINT);
    url.searchParams.set(
        "model_id",
        model === "elevenlabs/scribe-v3-live"
            ? "scribe_v3_live"
            : "scribe_v2_realtime",
    );
    url.searchParams.set("audio_format", config.audioFormat);
    url.searchParams.set("commit_strategy", config.commitStrategy);
    if (config.languageCode) {
        url.searchParams.set("language_code", config.languageCode);
    }
    for (const language of config.secondaryLanguages ?? []) {
        url.searchParams.append("secondary_languages", language);
    }
    if (config.vadThreshold !== undefined) {
        url.searchParams.set("vad_threshold", String(config.vadThreshold));
    }
    if (config.vadSilenceThresholdSecs !== undefined) {
        url.searchParams.set(
            "vad_silence_threshold_secs",
            String(config.vadSilenceThresholdSecs),
        );
    }
    return url.toString();
}

async function connectScribeRealtime(
    c: Context<Env>,
    config: ScribeRealtimeConfig,
): Promise<WebSocket | Response> {
    const apiKey = c.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
        throw new HTTPException(503, {
            message: "ElevenLabs realtime provider is not configured.",
        });
    }

    const response = await connectRealtime(
        buildScribeRealtimeUrl(config, c.var.model.resolved),
        {
            headers: {
                "xi-api-key": apiKey,
                Upgrade: "websocket",
            },
        },
    );
    const upstreamSocket = response.webSocket;
    if (upstreamSocket) {
        upstreamSocket.binaryType = "arraybuffer";
        return upstreamSocket;
    }

    return new Response(await response.text(), {
        status: response.status,
        headers: {
            "Content-Type":
                response.headers.get("Content-Type") || "application/json",
            "Cache-Control": "no-store",
        },
    });
}

function isOpen(socket: WebSocket): boolean {
    return socket.readyState === WebSocket.OPEN;
}

function isClosable(socket: WebSocket): boolean {
    return (
        socket.readyState === WebSocket.CONNECTING ||
        socket.readyState === WebSocket.OPEN
    );
}

function normalizeCloseCode(code?: number): number | undefined {
    if (
        !code ||
        code === 1004 ||
        code === 1005 ||
        code === 1006 ||
        code === 1015
    ) {
        return undefined;
    }
    if (code < 1000 || code > 4999) return undefined;
    return code;
}

function closeSocket(socket: WebSocket, code?: number, reason?: string): void {
    if (!isClosable(socket)) return;
    const closeCode = normalizeCloseCode(code);
    if (closeCode) {
        socket.close(closeCode, reason);
    } else {
        socket.close();
    }
}

function forwardMessage(
    source: WebSocket,
    target: WebSocket,
    validate: (data: unknown) => string | null,
    onReject: (error: string) => void,
    transform?: (data: unknown) => unknown,
    /** Runs before each message is sent, in order; false drops it. */
    admit?: (data: unknown) => Promise<boolean>,
): void {
    let queue = Promise.resolve();
    const send = (data: unknown) =>
        target.send((transform?.(data) ?? data) as string | ArrayBuffer);
    source.addEventListener("message", (event) => {
        if (!isOpen(target)) return;
        const error = validate(event.data);
        if (error) {
            closeSocket(source, 1008, error);
            onReject(error);
            return;
        }
        if (!admit) return send(event.data);
        queue = queue.then(async () => {
            if (isOpen(target) && (await admit(event.data)) && isOpen(target))
                send(event.data);
        });
    });
}

function inspectAudioBase64(
    base64: unknown,
    audioFormat: ScribeAudioFormat,
): { audioSeconds: number } | { error: string } {
    if (typeof base64 !== "string") {
        return { error: "input_audio_buffer.append requires audio." };
    }
    if (
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/.test(
            base64,
        )
    ) {
        return { error: "input_audio_buffer.append audio is invalid base64." };
    }
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    const byteLength = Math.floor((base64.length * 3) / 4) - padding;
    if (audioFormat !== "ulaw_8000" && byteLength % 2 !== 0) {
        return {
            error: "PCM audio chunks must contain complete 16-bit samples.",
        };
    }

    return {
        audioSeconds: byteLength / SCRIBE_BYTES_PER_SECOND[audioFormat],
    };
}

function scribeSession(
    config: ScribeRealtimeConfig,
    sessionId: string,
    model: string,
) {
    const format =
        config.audioFormat === "ulaw_8000"
            ? { type: "audio/pcmu" }
            : { type: "audio/pcm", rate: 24_000 };
    const turnDetection =
        config.commitStrategy === "vad"
            ? {
                  type: "server_vad",
                  ...(config.vadThreshold !== undefined && {
                      threshold: config.vadThreshold,
                  }),
                  ...(config.vadSilenceThresholdSecs !== undefined && {
                      silence_duration_ms:
                          config.vadSilenceThresholdSecs * 1000,
                  }),
              }
            : null;
    const languages = [
        config.languageCode,
        ...(config.secondaryLanguages ?? []),
    ].filter((language): language is string => Boolean(language));

    return {
        id: sessionId,
        object: "realtime.session",
        type: "transcription",
        audio: {
            input: {
                format,
                transcription: {
                    model,
                    ...(config.prompt && { prompt: config.prompt }),
                    ...(languages.length && { languages }),
                },
                turn_detection: turnDetection,
            },
        },
    };
}

const REALTIME_CONNECT_TIMEOUT_MS = 10_000;

/** Bound only the upgrade handshake; the connected socket has no deadline. */
async function connectRealtime(
    url: string,
    init: RequestInit,
): Promise<WebSocketResponse> {
    const deadline = new AbortController();
    const timer = setTimeout(
        () => deadline.abort(),
        REALTIME_CONNECT_TIMEOUT_MS,
    );
    try {
        return (await fetch(url, {
            ...init,
            signal: deadline.signal,
        })) as WebSocketResponse;
    } finally {
        clearTimeout(timer);
    }
}
// Audio held while the upstream connects or the wallet hold grows.
const MAX_SCRIBE_QUEUE_FRAMES = 512;
const MAX_SCRIBE_QUEUE_BYTES = 8 * 1024 * 1024;

const SCRIBE_ERROR_MESSAGE_TYPES = new Set([
    "auth_error",
    "chunk_size_exceeded",
    "commit_throttled",
    "error",
    "input_error",
    "insufficient_audio_activity",
    "invalid_request",
    "queue_overflow",
    "quota_exceeded",
    "rate_limited",
    "resource_exhausted",
    "session_time_limit_exceeded",
    "transcriber_error",
    "unaccepted_terms",
]);

function parseScribeSessionUpdate(
    event: Record<string, unknown>,
    current: ScribeRealtimeConfig,
): { config: ScribeRealtimeConfig } | { error: string; param?: string } {
    const session = asRecord(event.session);
    const input = asRecord(asRecord(session.audio).input);
    const next = { ...current };
    if (input.format !== undefined) {
        const format = asRecord(input.format);
        if (format.type === "audio/pcmu") {
            next.audioFormat = "ulaw_8000";
        } else if (format.type === "audio/pcm" && format.rate === 24_000) {
            next.audioFormat = "pcm_24000";
        } else {
            return {
                error: "Scribe realtime transcription supports OpenAI PCM at 24000 Hz and PCMU audio.",
                param: "session.audio.input.format",
            };
        }
    }

    const transcription = asRecord(input.transcription);
    if (
        transcription.prompt !== undefined &&
        typeof transcription.prompt !== "string"
    ) {
        return {
            error: "transcription.prompt must be a string.",
            param: "session.audio.input.transcription.prompt",
        };
    }
    if (typeof transcription.prompt === "string") {
        next.prompt = transcription.prompt || undefined;
    }
    if (transcription.languages !== undefined) {
        if (
            !Array.isArray(transcription.languages) ||
            transcription.languages.some(
                (language) =>
                    typeof language !== "string" ||
                    !/^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(language),
            )
        ) {
            return {
                error: "transcription.languages must contain language codes.",
                param: "session.audio.input.transcription.languages",
            };
        }
        next.languageCode = transcription.languages[0] as string | undefined;
        next.secondaryLanguages = transcription.languages.slice(1) as string[];
    }

    if (input.turn_detection === null) {
        next.commitStrategy = "manual";
        next.vadThreshold = undefined;
        next.vadSilenceThresholdSecs = undefined;
    } else if (input.turn_detection !== undefined) {
        const turnDetection = asRecord(input.turn_detection);
        if (turnDetection.type !== "server_vad") {
            return {
                error: 'Scribe realtime transcription supports null or "server_vad" turn detection.',
                param: "session.audio.input.turn_detection.type",
            };
        }
        if (
            turnDetection.threshold !== undefined &&
            (typeof turnDetection.threshold !== "number" ||
                turnDetection.threshold < 0 ||
                turnDetection.threshold > 1)
        ) {
            return {
                error: "turn_detection.threshold must be between 0 and 1.",
                param: "session.audio.input.turn_detection.threshold",
            };
        }
        if (
            turnDetection.silence_duration_ms !== undefined &&
            (typeof turnDetection.silence_duration_ms !== "number" ||
                turnDetection.silence_duration_ms <= 0)
        ) {
            return {
                error: "turn_detection.silence_duration_ms must be positive.",
                param: "session.audio.input.turn_detection.silence_duration_ms",
            };
        }
        next.commitStrategy = "vad";
        next.vadThreshold = turnDetection.threshold as number | undefined;
        next.vadSilenceThresholdSecs =
            typeof turnDetection.silence_duration_ms === "number"
                ? turnDetection.silence_duration_ms / 1000
                : undefined;
    }

    return { config: next };
}

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function numeric(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function positiveEntries(usage: Usage): Usage {
    return Object.fromEntries(
        Object.entries(usage).filter(([, value]) => value && value > 0),
    ) as Usage;
}

function hasPositiveUsage(usage: Usage): boolean {
    return Object.values(usage).some((value) => value && value > 0);
}

function addUsage(target: Usage, delta: Usage): void {
    for (const [usageType, amount] of Object.entries(delta) as [
        UsageType,
        number,
    ][]) {
        if (!amount || amount <= 0) continue;
        target[usageType] = (target[usageType] ?? 0) + amount;
    }
}

type ParsedRealtimeUsage = {
    usage: Usage;
    cacheUsage: RealtimeCacheUsage;
    cacheDetailsIncomplete: boolean;
};

function parseRealtimeUsage(rawUsage: unknown): ParsedRealtimeUsage | null {
    const parsed = RealtimeUsageSchema.safeParse(rawUsage);
    if (!parsed.success) return null;
    const usage = parsed.data;
    const inputDetails = usage.input_token_details ?? {};
    const outputDetails = usage.output_token_details ?? {};
    const cachedDetails = inputDetails.cached_tokens_details ?? {};

    const cachedTextTokens = numeric(cachedDetails.text_tokens);
    const cachedAudioTokens = numeric(cachedDetails.audio_tokens);
    const cachedImageTokens = numeric(cachedDetails.image_tokens);
    const reportedCachedTokens = numeric(inputDetails.cached_tokens);
    const detailedCachedTokens =
        cachedTextTokens + cachedAudioTokens + cachedImageTokens;
    const cachedTokens = reportedCachedTokens || detailedCachedTokens;
    const cacheDetailsIncomplete =
        reportedCachedTokens > 0 &&
        (inputDetails.cached_tokens_details == null ||
            detailedCachedTokens !== reportedCachedTokens);

    const promptAudioTokens = Math.max(
        0,
        numeric(inputDetails.audio_tokens) - cachedAudioTokens,
    );
    const promptImageTokens = Math.max(
        0,
        numeric(inputDetails.image_tokens) - cachedImageTokens,
    );
    const totalInputTokens =
        numeric(usage.input_tokens) ||
        numeric(inputDetails.text_tokens) +
            numeric(inputDetails.audio_tokens) +
            numeric(inputDetails.image_tokens);
    const promptTextTokens = Math.max(
        0,
        totalInputTokens - cachedTokens - promptAudioTokens - promptImageTokens,
    );
    const completionAudioTokens = numeric(outputDetails.audio_tokens);
    const outputTokenTotal = numeric(usage.output_tokens);
    const totalOutputTokens =
        outputTokenTotal ||
        numeric(outputDetails.text_tokens) + completionAudioTokens;
    const completionTextTokens = Math.max(
        numeric(outputDetails.text_tokens),
        totalOutputTokens - completionAudioTokens,
    );

    return {
        usage: positiveEntries({
            promptTextTokens,
            promptCachedTokens: cachedTokens,
            promptAudioTokens,
            promptImageTokens,
            completionTextTokens,
            completionAudioTokens,
        }),
        cacheUsage: {
            audioTokens: cachedAudioTokens,
            imageTokens: cachedImageTokens,
        },
        cacheDetailsIncomplete,
    };
}

function realtimeUsageToUsage(rawUsage: unknown): Usage {
    return parseRealtimeUsage(rawUsage)?.usage ?? {};
}

function extractResponseBilling(
    eventData: unknown,
): ParsedRealtimeUsage | null {
    const event = asRecord(eventData);
    if (event.type !== "response.done") return null;
    const response = asRecord(event.response);
    const parsed = parseRealtimeUsage(response.usage);
    return parsed && Object.keys(parsed.usage).length ? parsed : null;
}

function parseEventData(data: unknown): unknown | null {
    if (typeof data !== "string") return null;
    try {
        return JSON.parse(data);
    } catch {
        return null;
    }
}

function validateClientRealtimeEvent(
    data: unknown,
    allowTranscription: boolean,
): string | null {
    const event = asRecord(parseEventData(data));
    if (allowTranscription) {
        const transcription = asRecord(
            asRecord(asRecord(event.session).audio).input,
        ).transcription;
        const requestedModel = asRecord(transcription).model;
        return typeof requestedModel === "string" &&
            requestedModel !== "openai/gpt-live-transcribe" &&
            requestedModel !== "gpt-live-transcribe"
            ? "openai/gpt-live-transcribe sessions cannot select another transcription model."
            : null;
    }
    const eventType = event.type;
    if (
        typeof eventType === "string" &&
        (eventType.startsWith("transcription_session.") ||
            isInputAudioTranscriptionEventType(eventType))
    ) {
        return UNSUPPORTED_TRANSCRIPTION_MESSAGE;
    }

    const session = asRecord(event.session);
    if (session.type === "transcription") {
        return UNSUPPORTED_TRANSCRIPTION_MESSAGE;
    }
    if (
        session.input_audio_transcription !== undefined &&
        session.input_audio_transcription !== null
    ) {
        return UNSUPPORTED_TRANSCRIPTION_MESSAGE;
    }
    const audioInput = asRecord(asRecord(session.audio).input);
    if (
        audioInput.transcription !== undefined &&
        audioInput.transcription !== null
    ) {
        return UNSUPPORTED_TRANSCRIPTION_MESSAGE;
    }

    return null;
}

function validateElevenClientEvent(data: unknown): string | null {
    const event = asRecord(parseEventData(data));
    // ElevenLabs accepts some JSON that JSON.parse refuses, such as NaN. Passed
    // on unread, it could select a model the key may not use.
    if (typeof event.type !== "string") {
        return "Expected an OpenAI Realtime JSON event.";
    }
    // ElevenLabs drops images silently, so the model would answer without them.
    return [event.item, asRecord(event.response).input]
        .flat()
        .flatMap((item) => asRecord(item).content)
        .some((part) => asRecord(part).type === "input_image")
        ? "This realtime model does not accept image input."
        : null;
}

function isInputAudioTranscriptionEventType(type: unknown): type is string {
    return (
        typeof type === "string" &&
        type.startsWith("conversation.item.input_audio_transcription.")
    );
}

function validateUpstreamRealtimeEvent(
    data: unknown,
    allowTranscription: boolean,
): string | null {
    if (allowTranscription) return null;
    const event = asRecord(parseEventData(data));
    return isInputAudioTranscriptionEventType(event.type)
        ? UNSUPPORTED_TRANSCRIPTION_MESSAGE
        : null;
}

/**
 * The provider's session events name the deployment, not the model callers
 * request ("gpt-realtime-2-1" is an Azure deployment id, not a name in
 * /models). Rewrite the top-level session.model to the registry's public
 * identity, as every other surface does. Without a deployment, any model the
 * session names is replaced.
 */
function rewriteSessionModel(
    data: unknown,
    deployment: string | undefined,
    publicModel: string,
): unknown {
    const event = asRecord(parseEventData(data));
    const session = asRecord(event.session);
    if (typeof session.model !== "string") return data;
    if (deployment && session.model !== deployment) return data;
    session.model = publicModel;
    return JSON.stringify(event);
}

function rewriteLiveTranscriptionModel(
    data: unknown,
    from: string | readonly string[],
    to: string,
): unknown {
    const event = asRecord(parseEventData(data));
    const audioInput = asRecord(asRecord(asRecord(event.session).audio).input);
    const transcription = asRecord(audioInput.transcription);
    if (!Object.keys(transcription).length) return data;
    const matches =
        typeof from !== "string"
            ? from.includes(transcription.model as string)
            : transcription.model === from;
    if (transcription.model === undefined || matches) {
        transcription.model = to;
        return JSON.stringify(event);
    }
    return data;
}

function getPostDeductionBalances(
    payerBucket: "tier" | "pack" | null,
    balances: { tierBalance: number; packBalance: number },
) {
    if (!payerBucket) {
        return {};
    }
    return {
        ...payerBucketToMeter(payerBucket),
        balances: {
            "v1:meter:tier": balances.tierBalance,
            "v1:meter:pack": balances.packBalance,
        },
    };
}

function createRealtimeTrackingEvent(args: {
    tracking: RealtimeBillingContext;
    startTime: Date;
    endTime: Date;
    usage: Usage;
    cost: UsageCost;
    price: UsagePrice;
    adjustments: BillingAdjustment[];
    markup: MarkupResolution | null;
    payerBucket: "tier" | "pack" | null;
    balances: { tierBalance: number; packBalance: number };
}): TinybirdEvent {
    const modelUsed =
        args.tracking.servingRoute?.id ?? args.tracking.resolvedModelRequested;
    return {
        id: generateRandomId(),
        requestId: args.tracking.requestId,
        requestPath: args.tracking.requestPath,
        startTime: args.startTime,
        endTime: args.endTime,
        responseTime: args.endTime.getTime() - args.startTime.getTime(),
        responseStatus: 200,
        environment: args.tracking.environment,
        eventType: "generate.realtime",
        ipSubnet: args.tracking.ipSubnet,
        ipHash: args.tracking.ipHash,
        ...args.tracking.identity,
        modelRequested: args.tracking.modelRequested,
        resolvedModelRequested: args.tracking.resolvedModelRequested,
        modelUsed,
        fallbackUsed: modelUsed !== args.tracking.resolvedModelRequested,
        modelProviderUsed: (
            args.tracking.servingRoute?.definition ??
            args.tracking.modelDefinition
        ).provider,
        upstreamRequestId: args.tracking.upstreamRequestId,
        isBilledUsage: true,
        ...getPostDeductionBalances(args.payerBucket, args.balances),
        ...priceToEventParams(args.tracking.modelPriceDefinition),
        ...usageToEventParams(args.usage),
        ...reduceAdjustmentsToEventFields(args.adjustments),
        totalCost: args.cost.totalCost,
        totalPrice: args.tracking.deduction?.billedPrice ?? 0,
        devPrice: args.price.totalPrice,
        markupRate: args.markup?.markupRate ?? 0,
    };
}

function sessionBilling(tracking: RealtimeBillingContext, usage: Usage) {
    return calculateUsageBilling({
        model: tracking.resolvedModelRequested,
        usage,
        servedBy: tracking.servingRoute?.definition ?? tracking.modelDefinition,
        quotedBy: tracking.modelDefinition,
        output: {
            realtimeCache: tracking.cacheUsage,
            elevenRealtime: tracking.elevenRealtime,
        },
    });
}

async function settleRealtimeSession(
    c: SettlementContext,
    tracking: RealtimeBillingContext,
): Promise<void> {
    if (tracking.settled) return;
    const { finalize } = tracking;
    tracking.finalize = undefined;
    if ((await finalize?.()) === false) {
        tracking.settled = true;
        return;
    }
    // Settle what the session reserved, including a raise still in flight.
    await tracking.funded;
    tracking.settlementAttempts += 1;

    const usage = positiveEntries(tracking.usage);
    const { cost, price, adjustments } = sessionBilling(tracking, usage);
    // Nothing to bill: the key's reservation and the hold go back.
    if (price.totalPrice <= 0) {
        await releaseSessionHold(c, tracking);
        tracking.settled = true;
        await tracking.cleanup?.();
        return;
    }

    const eventEndTime = new Date();
    const db = drizzle(c.env.DB) as unknown as Parameters<
        typeof handleBalanceDeduction
    >[0]["db"];

    if (!tracking.deduction) {
        if (tracking.deductionAttempted) return;
        tracking.deductionAttempted = true;
        tracking.deduction = await handleBalanceDeduction({
            db,
            isBilledUsage: true,
            totalPrice: price.totalPrice,
            userId: tracking.identity.userId,
            apiKeyId: tracking.identity.apiKeyId,
            apiKeyPollenBalance: tracking.apiKeyPollenBalance,
            byopClientKeyId: tracking.byopClientKeyId,
            modelPaidOnly: requiresPaidBalance(
                tracking.modelDefinition.paidOnly,
                true,
            ),
            questPollenOnly: tracking.questPollenOnly,
            walletHoldId: tracking.walletHold?.id,
        }).catch(async (error) => {
            // Releasing the hold gives back its wallet and key budget. A
            // recoverable session keeps it: that hold is still to be settled.
            if (!tracking.recoverable) await releaseSessionHold(c, tracking);
            throw error;
        });
    }
    // Its coordinator settled the hold first, with its own event.
    if (tracking.recoverable && !tracking.deduction.payerBucket) {
        tracking.settled = true;
        await tracking.cleanup?.();
        return;
    }

    const balances = await getUserBalance(db, tracking.identity.userId);
    const paidBefore = paidBalanceBeforeCharge(tracking.deduction);
    if (paidBefore != null) balances.packBalance = paidBefore;
    await sendToTinybird(
        createRealtimeTrackingEvent({
            tracking,
            startTime: tracking.sessionStartTime,
            endTime: eventEndTime,
            usage,
            cost,
            price,
            adjustments,
            markup: tracking.deduction.markup,
            payerBucket: tracking.deduction.payerBucket,
            balances,
        }),
        c.env.TINYBIRD_INGEST_URL,
        c.env.TINYBIRD_INGEST_TOKEN,
        c.var.log.getChild("realtime"),
    );
    tracking.settled = true;
    await tracking.cleanup?.();
}

const UNFUNDED_MESSAGE = "Session ended: the balance cannot cover more usage.";
// Renew a hold well before it stops counting, so an open session keeps its funds
// and its concurrency slot. Renewal happens when a usage report arrives (even an
// empty one, such as Scribe's empty commit): a session with no report for a
// whole TTL loses both until its next one.
const HOLD_RENEW_MS = (HOLD_TTL_SECONDS / 2) * 1000;

/**
 * Raises a session's hold to what it has spent plus one more UNSIZED_HOLD when
 * spending passes the hold or the hold is due for renewal, and a budgeted key's
 * reservation to that hold, or all the key has left down to what was spent,
 * when spending passes the reservation. When the balance or the key cannot
 * cover that, or the hold cannot be checked, the session ends. Reports that arrive while a raise is pending, and
 * balance other requests spend after an idle session's hold expires, can
 * still leave the final settlement above the hold.
 */
async function fundSession(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Promise<void> {
    const hold = tracking.walletHold;
    if (!hold || tracking.funding) return;
    tracking.funding = true;
    try {
        // Once settlement starts, it takes the hold and the key as they are.
        while (!tracking.deductionAttempted && !tracking.settlementInFlight) {
            const spent = withByopMarkup(
                sessionBilling(tracking, positiveEntries(tracking.usage)).price
                    .totalPrice,
                Boolean(c.var.auth.apiKey?.byopMarkupApplies),
            );
            const renew = Date.now() - hold.renewedAt >= HOLD_RENEW_MS;
            const keyShort =
                typeof tracking.apiKeyPollenBalance === "number" &&
                roundPollenLedgerAmount(spent) > (hold.keyReserved ?? 0);
            if (spent <= hold.amount && !renew && !keyShort) return;
            if (spent > hold.amount || renew) {
                const amount = Math.max(
                    hold.amount,
                    roundPollenLedgerAmount(spent + UNSIZED_HOLD),
                );
                // The session keeps forwarding while it is funded: a D1
                // refusal ends it now instead of after the retries' wait.
                const raised = await withoutD1Retry(() =>
                    raiseWalletHold(drizzle(c.env.DB), {
                        ...hold,
                        userId: tracking.identity.userId,
                        amount,
                    }),
                );
                if (!raised) return stopSession(tracking);
                hold.amount = amount;
                hold.renewedAt = Date.now();
            }
            if (keyShort) {
                await withoutD1Retry(() =>
                    reserveKeyBudget(c, hold, hold.amount, spent),
                );
            }
        }
    } catch (error) {
        // A key out of budget ends the session like an empty wallet.
        if (!(error instanceof PaymentRequiredError))
            c.get("log")
                .getChild("realtime")
                .error("Realtime session not funded: {error}", {
                    error:
                        error instanceof Error ? error.message : String(error),
                });
        stopSession(tracking);
    } finally {
        tracking.funding = false;
    }
}

function stopSession(tracking: RealtimeBillingContext): void {
    if (!tracking.deductionAttempted) tracking.stop?.();
}

/** Records the usage and funds the session for it unless a raise is already pending. */
function addSessionUsage(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
    usage: Usage,
): Promise<void> {
    addUsage(tracking.usage, usage);
    const raising = tracking.funding;
    const funded = fundSession(c, tracking);
    if (!raising && tracking.funding) tracking.funded = funded;
    c.executionCtx.waitUntil(funded);
    return funded;
}

function endUnfundedSession(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
    downstream: WebSocket,
    upstream?: WebSocket,
): void {
    sendRealtimeError(
        downstream,
        UNFUNDED_MESSAGE,
        undefined,
        "insufficient_balance",
    );
    if (upstream) closeSocket(upstream, 1000);
    closeSocket(downstream, 1008, UNFUNDED_MESSAGE);
    scheduleRealtimeSettlement(c, tracking);
}

function collectBillingEvents(
    c: Context<Env>,
    upstream: WebSocket,
    billing: RealtimeBillingContext,
    onEvent: (event: Record<string, unknown>) => void,
): void {
    const log = c.get("log").getChild("realtime");
    upstream.addEventListener("message", (event) => {
        const eventData = parseEventData(event.data);
        const responseBilling = extractResponseBilling(eventData);
        if (responseBilling) {
            billing.cacheUsage.audioTokens +=
                responseBilling.cacheUsage.audioTokens;
            billing.cacheUsage.imageTokens +=
                responseBilling.cacheUsage.imageTokens;
            addSessionUsage(c, billing, responseBilling.usage);
            if (
                responseBilling.cacheDetailsIncomplete &&
                billing.modelPriceDefinition.promptAudioTokens !== undefined &&
                !billing.missingCacheDetailsWarned
            ) {
                billing.missingCacheDetailsWarned = true;
                log.warn(
                    "Realtime cached token modality details are missing or incomplete; unmatched cached tokens use the cached-text rate: model={model}",
                    { model: billing.resolvedModelRequested },
                );
            }
        } else {
            const usage = extractInputTranscriptionUsage(eventData);
            if (usage) addSessionUsage(c, billing, usage);
        }
        onEvent(asRecord(eventData));
    });
}

function extractInputTranscriptionUsage(eventData: unknown): Usage | null {
    const event = asRecord(eventData);
    if (!isInputAudioTranscriptionEventType(event.type)) return null;

    const rawUsage = asRecord(event.usage);
    if (
        rawUsage.type === "duration" &&
        typeof rawUsage.seconds === "number" &&
        Number.isFinite(rawUsage.seconds) &&
        rawUsage.seconds > 0
    ) {
        return { promptAudioSeconds: rawUsage.seconds };
    }

    const usage = realtimeUsageToUsage(event.usage);
    return hasPositiveUsage(usage) ? usage : null;
}

function scheduleRealtimeSettlement(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): void {
    if (tracking.settled || tracking.settlementInFlight) return;
    // A provider or the gateway can close the session first. Bound retries
    // from here unless the client already left before the usage drain.
    noteDisconnect(c.req.raw.signal);
    const log = c.get("log").getChild("realtime");
    tracking.settlementInFlight = true;
    // Socket callbacks can run outside the upgrade request's async context.
    // Both attempts must use the original disconnect time.
    const settle = () =>
        withD1DisconnectDeadline(c.req.raw, () =>
            settleRealtimeSession(c, tracking),
        );
    c.executionCtx.waitUntil(
        settle()
            .catch(() => {
                log.error("Realtime session billing failed");
                if (
                    tracking.settled ||
                    tracking.settlementAttempts >= 2 ||
                    (tracking.deductionAttempted && !tracking.deduction)
                ) {
                    return;
                }
                return settle().catch(() => {
                    log.error("Realtime session billing retry failed");
                });
            })
            .finally(() => {
                tracking.settlementInFlight = false;
            }),
    );
}

const ELEVEN_METER_MS = 10_000;
const ELEVEN_SAVE_TIMEOUT_MS = 5000;
const ELEVEN_FAILED_SAVES = 3;

/** Whether ElevenLabs starts a session's paid time on this client event. */
function startsElevenCharge(event: Record<string, unknown>): boolean {
    return (
        event.type === "input_audio_buffer.append" ||
        event.type === "input_audio_buffer.clear" ||
        event.type === "response.create" ||
        asRecord(event.item).type === "function_call_output"
    );
}

/**
 * ElevenLabs bills a session's connected time from its first input, plus its
 * tokens, and publishes the exact total after it closes. Until then the time
 * is measured here, so the hold keeps up with a session that stays silent.
 * A coordinator has the session before any input that costs money, and bills
 * and deletes it when this Worker cannot. `admit` lets a client event through;
 * `measure` counts and saves the paid use so far. `onUnsaved` ends a session
 * that cannot be saved.
 */
function meterElevenSession(
    c: Context<Env>,
    upstream: WebSocket,
    tracking: RealtimeBillingContext,
    onUnsaved: () => void,
): { admit: (data: unknown) => Promise<boolean>; measure: () => void } {
    const log = c.get("log").getChild("realtime");
    const apiKey = c.env.ELEVENLABS_API_KEY;
    // Only the record says whether peak pricing applied, so the hold assumes it.
    const charge: ElevenRealtimeCharge = { textReplies: 0, burstMinutes: 0 };
    tracking.elevenRealtime = charge;
    const opened = Promise.withResolvers<string>();
    let sessionId: string | undefined;
    let textOnly = false;
    /** Set once paid time runs; nothing is counted before. */
    let measuredAt: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    /** ElevenLabs got more than settings, so it may have a record. */
    let used = false;
    let final = false;
    let saves = 0;
    let lastSaved = 0;
    /** Saves after the last good one that failed, whatever order they end in. */
    let failedSaves: number[] = [];
    let saving: Promise<unknown> | undefined;

    const coordinator = () =>
        c.env.GENERATION_COORDINATOR.getByName(`realtime:${sessionId}`);
    /** Stores the session as measured so far, so its last use is never lost. */
    const trySave = async (number: number): Promise<boolean> => {
        const store = async () => {
            await opened.promise;
            const {
                modelDefinition,
                funded,
                stop,
                finalize,
                cleanup,
                ...session
            } = tracking;
            await coordinator().watchRealtime({
                ...session,
                recoverable: true,
                saves: number,
                final,
            });
        };
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                store(),
                new Promise((_, reject) => {
                    timeout = setTimeout(
                        () => reject(new Error("timed out")),
                        ELEVEN_SAVE_TIMEOUT_MS,
                    );
                }),
            ]);
            tracking.recoverable = true;
            lastSaved = Math.max(lastSaved, number);
            return true;
        } catch {
            failedSaves.push(number);
            log.error("ElevenLabs session not saved: session={session}", {
                session: sessionId,
            });
            return false;
        } finally {
            clearTimeout(timeout);
            failedSaves = failedSaves.filter((failed) => failed > lastSaved);
        }
    };
    /** Settlement waits for every save still running, not only the last. */
    const save = (): Promise<boolean> => {
        const saved = trySave(++saves);
        saving = Promise.all([saving, saved]);
        return saved;
    };
    const connectedTime = (): Usage => {
        const now = Date.now();
        const seconds = (now - (measuredAt ?? now)) / 1000;
        measuredAt = now;
        if (textOnly) return {};
        charge.burstMinutes += seconds / 60;
        return { promptAudioSeconds: seconds };
    };
    /** Keeps the hold as it is, however little the wallet has left. */
    const renewHold = async () => {
        const hold = tracking.walletHold;
        if (!hold) return;
        const { userId } = tracking.identity;
        try {
            await renewWalletHold(drizzle(c.env.DB), userId, hold.id);
            hold.renewedAt = Date.now();
        } catch {
            // Still due, so the next check renews it.
        }
    };
    const measure = () => {
        if (!tracking.finalize) return;
        if (!measuredAt) {
            const renewedAt = tracking.walletHold?.renewedAt ?? 0;
            if (Date.now() - renewedAt >= HOLD_RENEW_MS)
                c.executionCtx.waitUntil(renewHold());
            return;
        }
        addSessionUsage(c, tracking, connectedTime());
        c.executionCtx.waitUntil(
            save().then(() => {
                if (
                    failedSaves.length >= ELEVEN_FAILED_SAVES &&
                    tracking.finalize
                )
                    onUnsaved();
            }),
        );
    };
    upstream.addEventListener("message", ({ data }) => {
        const event = asRecord(parseEventData(data));
        const session = asRecord(event.session);
        if (typeof session.id === "string") {
            sessionId = session.id;
            tracking.upstreamRequestId = sessionId;
            opened.resolve(sessionId);
            // From here on, so the hold of a session without input stays live.
            timer ??= setInterval(measure, ELEVEN_METER_MS);
        }
        if (Array.isArray(session.output_modalities)) {
            // Fixed once the first input is sent.
            textOnly = !session.output_modalities.includes("audio");
        }
        if (textOnly && event.type === "response.done") charge.textReplies++;
    });

    tracking.finalize = async () => {
        clearInterval(timer);
        // Settings alone never start an ElevenLabs session.
        if (!used) return true;
        if (measuredAt) addUsage(tracking.usage, connectedTime());
        const record = sessionId
            ? await readSessionRecord(apiKey, sessionId)
            : undefined;
        if (record?.final) {
            final = true;
            tracking.usage = record.final.usage;
            tracking.elevenRealtime = record.final.charge;
            // Before the debit: if that fails, this is still what is owed.
            await save();
            return true;
        }
        // No input started paid time, so only a record can show a charge.
        if (!measuredAt) {
            tracking.usage = {};
            tracking.elevenRealtime = undefined;
            tracking.paidSince = undefined;
            if (!record?.found) return true;
        }
        await saving;
        if (!(await save())) await save();
        return !tracking.recoverable;
    };
    tracking.cleanup = async () => {
        await saving;
        if (!sessionId) return;
        if (final && !(await deleteSession(apiKey, sessionId))) {
            log.error("ElevenLabs session not deleted yet: session={session}", {
                session: sessionId,
            });
            if (!tracking.recoverable) await save();
            return;
        }
        if (tracking.recoverable) await coordinator().forgetRealtime();
    };

    const admit = async (data: unknown) => {
        const event = asRecord(parseEventData(data));
        if (measuredAt || event.type === "session.update") return true;
        if (startsElevenCharge(event)) {
            tracking.paidSince = new Date();
            const saved = await save();
            // The session can end while it is saved.
            if (!tracking.finalize || !isOpen(upstream)) return false;
            if (!saved) {
                onUnsaved();
                return false;
            }
            measuredAt = Date.now();
            // A full term from here: raising it can ask for more than is left.
            c.executionCtx.waitUntil(renewHold());
        }
        used = true;
        return true;
    };
    return { admit, measure };
}

/**
 * Checks a saved session: bills it once from its final record, or with
 * `estimate` from the last measured usage at the base rate if there is none.
 * Returns what is now settled; a billed session only waits for its record.
 * With `last`, a session that still cannot be billed is written off. `keep`
 * stores the exact charge before its debit, so a retry needs no other lookup.
 */
export async function recoverElevenSession(
    env: CloudflareBindings,
    session: SavedElevenSession,
    estimate: boolean,
    last: boolean,
    keep: (exact: SavedElevenSession) => Promise<void>,
): Promise<{ billed: boolean; final: boolean }> {
    const { upstreamRequestId = "", identity, walletHold } = session;
    const billed = Boolean(session.billed);
    // First, so neither a slow lookup nor a failed debit lets the hold lapse.
    if (!billed && !last && walletHold)
        await renewWalletHold(drizzle(env.DB), identity.userId, walletHold.id);
    const { final } = session.final
        ? { final: { usage: session.usage, charge: session.elevenRealtime } }
        : await readSessionRecord(env.ELEVENLABS_API_KEY, upstreamRequestId, 0);
    if (billed || !(final || estimate))
        return { billed, final: Boolean(final) };
    if (final && !session.final)
        await keep({
            ...session,
            usage: final.usage,
            elevenRealtime: final.charge,
            final: true,
        }).catch(() => {
            // The debit below can still work.
        });
    const log = getLogger(["hono"]);
    const context = {
        env,
        var: { auth: { user: { id: identity.userId } }, log },
    } as unknown as SettlementContext;
    const tracking: RealtimeBillingContext = {
        ...session,
        modelDefinition:
            REALTIME_SERVICES[
                session.resolvedModelRequested as RealtimeModelName
            ],
        usage: final?.usage ?? session.usage,
        elevenRealtime: final?.charge ?? {
            textReplies: session.elevenRealtime?.textReplies ?? 0,
            burstMinutes: 0,
        },
    };
    try {
        await settleRealtimeSession(context, tracking);
    } catch (error) {
        // With a deduction, only what follows the debit failed.
        if (!tracking.deduction) {
            if (!last) throw error;
            const billed = !(await writeOffSession(env, tracking));
            return { billed, final: Boolean(final) };
        }
    }
    // Its Worker had already billed it and only the deletion was left.
    if (tracking.deduction && !tracking.deduction.payerBucket)
        return { billed: true, final: Boolean(final) };
    const details = {
        session: upstreamRequestId,
        request: session.requestId,
        hold: walletHold?.id,
        price: tracking.deduction?.billedPrice ?? 0,
        paidSince: session.paidSince?.toISOString(),
    };
    if (final)
        log.info(
            "ElevenLabs session billed late from its final record: session={session} request={request} hold={hold} price={price}",
            details,
        );
    else
        log.error(
            "ElevenLabs session billed from an estimate, without a final record: session={session} request={request} hold={hold} price={price} paidSince={paidSince}",
            details,
        );
    return { billed: true, final: Boolean(final) };
}

/** Gives up a charge. False when its hold is gone, so nothing can be settled. */
async function writeOffSession(
    env: CloudflareBindings,
    tracking: RealtimeBillingContext,
): Promise<boolean> {
    const { identity, walletHold } = tracking;
    const released = await releaseWalletHold(
        drizzle(env.DB),
        identity.userId,
        walletHold?.id ?? "",
    ).catch(() => undefined);
    const log = getLogger(["hono"]);
    // A settlement removes the hold, but so does deleting the account.
    if (released === false) {
        log.error(
            "ElevenLabs session settlement unconfirmed, its hold is already gone: session={session} request={request} hold={hold}",
            {
                session: tracking.upstreamRequestId,
                request: tracking.requestId,
                hold: walletHold?.id,
            },
        );
        return false;
    }
    log.error(
        released
            ? "ElevenLabs session written off: session={session} request={request} hold={hold} unbilled={unbilled}"
            : "ElevenLabs session written off, debit unconfirmed and hold not released: session={session} request={request} hold={hold} unbilled={unbilled}",
        {
            session: tracking.upstreamRequestId,
            request: tracking.requestId,
            hold: walletHold?.id,
            unbilled: sessionBilling(tracking, positiveEntries(tracking.usage))
                .price.totalPrice,
        },
    );
    return true;
}

function wireClose(
    source: WebSocket,
    end: (code?: number, reason?: string) => void,
): void {
    source.addEventListener("close", (event) => {
        try {
            if (event.wasClean && source.readyState !== WebSocket.CLOSED) {
                const closeCode = normalizeCloseCode(event.code);
                if (closeCode) source.close(closeCode, event.reason);
                else source.close();
            }
        } finally {
            end(event.code, event.reason);
        }
    });
    source.addEventListener("error", () => {
        try {
            closeSocket(source, 1011, "Realtime proxy error");
        } finally {
            end(1011, "Realtime proxy error");
        }
    });
}

function proxyRealtimeWebSockets(
    c: Context<Env>,
    upstream: WebSocket,
    tracking: RealtimeBillingContext,
    deployment: string,
): Response {
    const pair = new WebSocketPair();
    const [client, downstream] = Object.values(pair) as [WebSocket, WebSocket];
    const allowTranscription =
        tracking.resolvedModelRequested === "openai/gpt-live-transcribe";
    const eleven = tracking.resolvedModelRequested in ELEVEN_REALTIME_MODELS;

    downstream.binaryType = "arraybuffer";
    tracking.stop = () => endUnfundedSession(c, tracking, downstream, upstream);
    const settle = () => scheduleRealtimeSettlement(c, tracking);

    // response.done (or the transcription's completion) is the only usage a
    // response reports, so a client that leaves mid-response must not take
    // the bill with it: cancel the response and wait, like Gemini Live, for
    // its usage before closing upstream and settling. Client requests count
    // until the provider acknowledges them; acknowledged work is tracked by
    // id, since out-of-band responses run alongside the conversation's.
    const [request, start, ends, idOf]: [
        string,
        string,
        string[],
        (event: Record<string, unknown>) => unknown,
    ] = allowTranscription
        ? [
              "input_audio_buffer.commit",
              "input_audio_buffer.committed",
              [
                  "conversation.item.input_audio_transcription.completed",
                  "conversation.item.input_audio_transcription.failed",
              ],
              (event) => event.item_id,
          ]
        : [
              "response.create",
              "response.created",
              ["response.done"],
              (event) => asRecord(event.response).id,
          ];
    let requested = 0;
    const running = new Set<unknown>();
    let clientGone = false;
    let drained = () => {};
    const cancel = (id: unknown) => {
        if (!allowTranscription) {
            sendRealtimeEvent(upstream, {
                type: "response.cancel",
                response_id: id,
            });
        }
    };
    const endClient = (code?: number, reason?: string) => {
        if (clientGone) return;
        clientGone = true;
        // Start the D1 deadline before draining upstream usage. Closing a
        // WebSocket need not abort the original upgrade request.
        noteDisconnect(c.req.raw.signal);
        const end = () => {
            closeSocket(upstream, code, reason);
            settle();
        };
        // ElevenLabs' session record also covers the responses this cuts off.
        if (eleven || (!requested && !running.size)) return end();
        for (const id of running) cancel(id);
        c.executionCtx.waitUntil(
            new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 15_000);
                drained = () => {
                    clearTimeout(timer);
                    resolve();
                };
            }).then(end),
        );
    };

    const meter = eleven
        ? meterElevenSession(c, upstream, tracking, () => {
              const message = "The session could not be saved. Try again.";
              sendRealtimeError(
                  downstream,
                  message,
                  undefined,
                  "provider_error",
              );
              closeSocket(downstream, 1011, message);
              endClient(1011, message);
          })
        : undefined;
    collectBillingEvents(c, upstream, tracking, (event) => {
        const id = idOf(event);
        if (event.type === start) {
            requested = Math.max(0, requested - 1);
            running.add(id);
            if (clientGone) cancel(id);
        } else if (ends.includes(event.type as string)) {
            running.delete(id);
            // Its tokens are counted by now.
            meter?.measure();
            if (!requested && !running.size) drained();
        }
    });
    downstream.addEventListener("message", ({ data }) => {
        if (asRecord(parseEventData(data)).type === request) requested++;
    });
    forwardMessage(
        downstream,
        upstream,
        eleven
            ? validateElevenClientEvent
            : (data) => validateClientRealtimeEvent(data, allowTranscription),
        (error) => endClient(1008, error),
        eleven
            ? (data) => rewriteSessionModel(data, undefined, deployment)
            : allowTranscription
              ? (data) =>
                    rewriteLiveTranscriptionModel(
                        data,
                        ["openai/gpt-live-transcribe", "gpt-live-transcribe"],
                        deployment,
                    )
              : undefined,
        meter?.admit,
    );
    forwardMessage(
        upstream,
        downstream,
        (data) =>
            validateUpstreamRealtimeEvent(data, allowTranscription || eleven),
        (error) => {
            closeSocket(downstream, 1008, error);
            settle();
        },
        allowTranscription
            ? (data) =>
                  rewriteLiveTranscriptionModel(
                      data,
                      deployment,
                      "openai/gpt-live-transcribe",
                  )
            : (data) =>
                  rewriteSessionModel(
                      data,
                      eleven ? undefined : deployment,
                      c.var.model.resolved,
                  ),
    );
    wireClose(downstream, endClient);
    wireClose(upstream, (code, reason) => {
        drained();
        closeSocket(downstream, code, reason);
        settle();
    });
    downstream.accept({ allowHalfOpen: true });
    upstream.accept({ allowHalfOpen: true });
    if (eleven) {
        // Every ElevenLabs session opens as Mini; the model is a session setting.
        sendRealtimeEvent(upstream, {
            type: "session.update",
            session: { type: "realtime", model: deployment },
        });
    }
    if (allowTranscription) {
        // The transcription deployment ships with transcription disabled by
        // default (session.created reports audio.input.transcription: null),
        // so a session without a client session.update streams audio into a
        // session that returns no transcripts and reports no usage — nothing
        // to bill and nothing to show. OpenAI's transcription sessions
        // transcribe by default; enable it here as the baseline. A client
        // session.update still overrides this, and the provider's echo
        // reaches the client with the public model name.
        upstream.send(
            JSON.stringify({
                type: "session.update",
                session: {
                    type: "transcription",
                    audio: {
                        input: {
                            // The session's own defaults, restated so a
                            // replacement-semantics provider cannot drop them.
                            format: { type: "audio/pcm", rate: 24000 },
                            transcription: { model: deployment },
                        },
                    },
                },
            }),
        );
    }

    return new Response(null, {
        status: 101,
        webSocket: client,
    } as WebSocketResponseInit);
}

const LIVE_DELEGATION_MESSAGE =
    "GPT-Live sessions support only client delegation.";

/** Names the provider's model in session.start, whatever the client sent. */
function rewriteLiveSessionStart(data: unknown, deployment: string): unknown {
    const event = asRecord(parseEventData(data));
    if (event.type !== "session.start") return data;
    event.session = { ...asRecord(event.session), model: deployment };
    return JSON.stringify(event);
}

/**
 * GPT-Live reports the session's billed seconds as a running total, in
 * session.usage.updated and finally in session.closed. A client that leaves
 * must not take that final total with it: close the session upstream and wait
 * for session.closed, as OpenAI's own examples do, before settling.
 * "responses" delegation would run a backend model billed apart from the
 * seconds, so clients delegate to their own backend.
 */
function proxyLiveWebSockets(
    c: Context<Env>,
    upstream: WebSocket,
    tracking: RealtimeBillingContext,
    deployment: string,
): Response {
    const pair = new WebSocketPair();
    const [client, downstream] = Object.values(pair) as [WebSocket, WebSocket];
    downstream.binaryType = "arraybuffer";
    tracking.stop = () => endUnfundedSession(c, tracking, downstream, upstream);
    const settle = () => scheduleRealtimeSettlement(c, tracking);
    let billedSeconds = 0;
    let clientGone = false;
    let closed = () => {};

    const endClient = (code?: number, reason?: string) => {
        if (clientGone) return;
        clientGone = true;
        const end = () => {
            closeSocket(upstream, code, reason);
            settle();
        };
        if (!isOpen(upstream)) return end();
        sendRealtimeEvent(upstream, { type: "session.close" });
        c.executionCtx.waitUntil(
            new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 15_000);
                closed = () => {
                    clearTimeout(timer);
                    resolve();
                };
            }).then(end),
        );
    };

    upstream.addEventListener("message", ({ data }) => {
        const event = asRecord(parseEventData(data));
        if (
            event.type !== "session.usage.updated" &&
            event.type !== "session.closed"
        )
            return;
        const seconds = numeric(asRecord(event.usage).seconds);
        if (seconds > billedSeconds) {
            addSessionUsage(c, tracking, {
                promptAudioSeconds: seconds - billedSeconds,
            });
            billedSeconds = seconds;
        }
        if (event.type === "session.closed") closed();
    });
    forwardMessage(
        downstream,
        upstream,
        (data) =>
            asRecord(
                asRecord(asRecord(parseEventData(data)).session).delegation,
            ).type === "responses"
                ? LIVE_DELEGATION_MESSAGE
                : null,
        (error) => endClient(1008, error),
        (data) => rewriteLiveSessionStart(data, deployment),
    );
    forwardMessage(
        upstream,
        downstream,
        () => null,
        () => {},
        (data) => rewriteSessionModel(data, deployment, c.var.model.resolved),
    );
    wireClose(downstream, endClient);
    wireClose(upstream, (code, reason) => {
        closed();
        closeSocket(downstream, code, reason);
        settle();
    });
    downstream.accept({ allowHalfOpen: true });
    upstream.accept({ allowHalfOpen: true });

    return new Response(null, {
        status: 101,
        webSocket: client,
    } as WebSocketResponseInit);
}

type QueuedScribeInput = {
    payload: string;
    audioSeconds: number;
};

function sendRealtimeEvent(socket: WebSocket, event: object): void {
    if (isOpen(socket)) socket.send(JSON.stringify(event));
}

function sendRealtimeError(
    socket: WebSocket,
    message: string,
    param?: string,
    code = "invalid_value",
): void {
    sendRealtimeEvent(socket, {
        event_id: `event_${generateRandomId()}`,
        type: "error",
        error: {
            type:
                code === "provider_error"
                    ? "server_error"
                    : "invalid_request_error",
            code,
            message,
            ...(param && { param }),
        },
    });
}

function proxyScribeOpenAIRealtime(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Response {
    const pair = new WebSocketPair();
    const [client, downstream] = Object.values(pair) as [WebSocket, WebSocket];
    const sessionId = `sess_${generateRandomId()}`;
    let config = { ...DEFAULT_SCRIBE_CONFIG };
    let upstream: WebSocket | undefined;
    let connecting: Promise<void> | undefined;
    let closed = false;
    let promptPending = false;
    let currentItemId = `item_${generateRandomId()}`;
    let previousItemId: string | null = null;
    let pendingTranscript = "";
    let emittedTranscript = "";
    const pendingItemIds: string[] = [];
    const queue: QueuedScribeInput[] = [];
    const log = c.get("log").getChild("realtime");
    tracking.stop = () => {
        closed = true;
        endUnfundedSession(c, tracking, downstream, upstream);
    };

    const sendQueue = () => {
        for (const input of queue.splice(0)) sendQueuedInput(input);
    };
    const hold = (input: QueuedScribeInput) => {
        queue.push(input);
        const bytes = queue.reduce((n, q) => n + q.payload.length, 0);
        if (
            queue.length <= MAX_SCRIBE_QUEUE_FRAMES &&
            bytes <= MAX_SCRIBE_QUEUE_BYTES
        ) {
            return;
        }
        queue.length = 0;
        closed = true;
        sendRealtimeError(downstream, "Realtime audio queue is full.", "audio");
        if (upstream) closeSocket(upstream, 1008, "Audio queue full");
        closeSocket(downstream, 1008, "Audio queue full");
        scheduleRealtimeSettlement(c, tracking);
    };
    const sendQueuedInput = (input: QueuedScribeInput) => {
        if (!upstream || !isOpen(upstream)) return;
        // Audio can arrive faster than real time; hold it while the wallet
        // hold grows, so a session sends no more audio until it is funded.
        if (tracking.funding) {
            hold(input);
            return;
        }
        upstream.send(input.payload);
        void addSessionUsage(c, tracking, {
            promptAudioSeconds: input.audioSeconds,
        }).then(sendQueue);
    };

    const completeTranscript = (providerEvent: Record<string, unknown>) => {
        const text =
            typeof providerEvent.text === "string"
                ? providerEvent.text
                : pendingTranscript;
        if (!text) return;
        const itemId = pendingItemIds.shift() ?? currentItemId;
        const eventBase = {
            item_id: itemId,
            content_index: 0,
        };
        const finalDelta = text.startsWith(emittedTranscript)
            ? text.slice(emittedTranscript.length)
            : "";
        if (finalDelta) {
            sendRealtimeEvent(downstream, {
                event_id: `event_${generateRandomId()}`,
                type: "conversation.item.input_audio_transcription.delta",
                ...eventBase,
                delta: finalDelta,
            });
        }
        sendRealtimeEvent(downstream, {
            event_id: `event_${generateRandomId()}`,
            type: "conversation.item.input_audio_transcription.completed",
            ...eventBase,
            transcript: text,
            ...(typeof providerEvent.language_code === "string" && {
                languages: [{ code: providerEvent.language_code }],
            }),
        });
        previousItemId = itemId;
        if (itemId === currentItemId) {
            currentItemId = `item_${generateRandomId()}`;
        }
        pendingTranscript = "";
        emittedTranscript = "";
    };

    const attachUpstream = (socket: WebSocket) => {
        upstream = socket;
        socket.binaryType = "arraybuffer";
        socket.addEventListener("message", (event) => {
            const providerEvent = asRecord(parseEventData(event.data));
            const messageType = providerEvent.message_type;
            if (typeof messageType !== "string") return;
            if (SCRIBE_ERROR_MESSAGE_TYPES.has(messageType)) {
                log.warn("Scribe realtime provider error: type={type}", {
                    type: messageType,
                });
                sendRealtimeError(
                    downstream,
                    "Realtime transcription failed.",
                    undefined,
                    "provider_error",
                );
                closeSocket(socket, 1011, "Realtime transcription failed");
                closeSocket(downstream, 1011, "Realtime transcription failed");
                scheduleRealtimeSettlement(c, tracking);
                return;
            }
            if (
                messageType === "partial_transcript" &&
                typeof providerEvent.text === "string"
            ) {
                pendingTranscript = providerEvent.text;
                if (pendingTranscript.startsWith(emittedTranscript)) {
                    const delta = pendingTranscript.slice(
                        emittedTranscript.length,
                    );
                    if (delta) {
                        sendRealtimeEvent(downstream, {
                            event_id: `event_${generateRandomId()}`,
                            type: "conversation.item.input_audio_transcription.delta",
                            item_id: pendingItemIds[0] ?? currentItemId,
                            content_index: 0,
                            delta,
                        });
                        emittedTranscript = pendingTranscript;
                    }
                }
                return;
            }
            if (
                (messageType === "final_transcript" ||
                    messageType === "final_transcript_with_timestamps") &&
                typeof providerEvent.text === "string"
            ) {
                pendingTranscript = providerEvent.text;
                return;
            }
            if (
                messageType === "committed_transcript" ||
                messageType === "committed_transcript_with_timestamps"
            ) {
                completeTranscript(providerEvent);
            }
        });
        socket.addEventListener("close", (event) => {
            closeSocket(downstream, event.code, event.reason);
            scheduleRealtimeSettlement(c, tracking);
        });
        socket.addEventListener("error", () => {
            sendRealtimeError(
                downstream,
                "Realtime transcription failed.",
                undefined,
                "provider_error",
            );
            closeSocket(downstream, 1011, "Realtime transcription failed");
            scheduleRealtimeSettlement(c, tracking);
        });
        socket.accept({ allowHalfOpen: true });
        if (closed) {
            closeSocket(socket);
            return;
        }
        sendQueue();
    };

    const ensureUpstream = () => {
        if (upstream || connecting) return;
        connecting = connectScribeRealtime(c, config)
            .then(async (result) => {
                if (result instanceof Response) {
                    await result.body?.cancel();
                    throw new Error(
                        `Scribe connection failed (${result.status})`,
                    );
                }
                attachUpstream(result);
            })
            .catch(() => {
                log.error("Scribe realtime connection failed");
                sendRealtimeError(
                    downstream,
                    "Realtime transcription failed.",
                    undefined,
                    "provider_error",
                );
                closeSocket(downstream, 1011, "Realtime transcription failed");
                scheduleRealtimeSettlement(c, tracking);
            });
        c.executionCtx.waitUntil(connecting);
    };

    const enqueueInput = (audio: string, commit: boolean) => {
        const inspected = inspectAudioBase64(audio, config.audioFormat);
        if ("error" in inspected) {
            sendRealtimeError(downstream, inspected.error, "audio");
            return;
        }
        const providerEvent: Record<string, unknown> = {
            message_type: "input_audio_chunk",
            audio_base_64: audio,
            ...(commit && { commit: true }),
        };
        if (promptPending && audio.length > 0 && config.prompt) {
            providerEvent.previous_text = config.prompt;
            promptPending = false;
        }
        const input = {
            payload: JSON.stringify(providerEvent),
            audioSeconds: inspected.audioSeconds,
        };
        if (upstream && isOpen(upstream)) sendQueuedInput(input);
        else hold(input);
        ensureUpstream();
    };

    downstream.binaryType = "arraybuffer";
    downstream.accept({ allowHalfOpen: true });
    sendRealtimeEvent(downstream, {
        event_id: `event_${generateRandomId()}`,
        type: "session.created",
        session: scribeSession(config, sessionId, c.var.model.resolved),
    });

    downstream.addEventListener("message", (message) => {
        const event = asRecord(parseEventData(message.data));
        if (!Object.keys(event).length || typeof event.type !== "string") {
            sendRealtimeError(
                downstream,
                "Expected an OpenAI Realtime JSON event.",
            );
            return;
        }
        if (event.type === "session.update") {
            const parsed = parseScribeSessionUpdate(event, config);
            if ("error" in parsed) {
                sendRealtimeError(downstream, parsed.error, parsed.param);
                return;
            }
            if (
                (upstream || connecting) &&
                buildScribeRealtimeUrl(parsed.config, c.var.model.resolved) !==
                    buildScribeRealtimeUrl(config, c.var.model.resolved)
            ) {
                sendRealtimeError(
                    downstream,
                    "Scribe audio format, languages, and turn detection cannot change after streaming starts.",
                    "session.audio.input",
                );
                return;
            }
            const promptChanged = parsed.config.prompt !== config.prompt;
            config = parsed.config;
            if (promptChanged) promptPending = Boolean(config.prompt);
            sendRealtimeEvent(downstream, {
                event_id: `event_${generateRandomId()}`,
                type: "session.updated",
                session: scribeSession(config, sessionId, c.var.model.resolved),
            });
            return;
        }
        if (event.type === "input_audio_buffer.append") {
            enqueueInput(event.audio as string, false);
            return;
        }
        if (event.type === "input_audio_buffer.commit") {
            const itemId = currentItemId;
            pendingItemIds.push(itemId);
            currentItemId = `item_${generateRandomId()}`;
            enqueueInput("", true);
            sendRealtimeEvent(downstream, {
                event_id: `event_${generateRandomId()}`,
                type: "input_audio_buffer.committed",
                previous_item_id: previousItemId,
                item_id: itemId,
            });
            previousItemId = itemId;
            return;
        }
        sendRealtimeError(
            downstream,
            `Unsupported client event: ${event.type}.`,
            "type",
            "invalid_event",
        );
    });
    downstream.addEventListener("close", (event) => {
        closed = true;
        if (upstream) closeSocket(upstream, event.code, event.reason);
        scheduleRealtimeSettlement(c, tracking);
    });
    downstream.addEventListener("error", () => {
        closed = true;
        if (upstream) closeSocket(upstream, 1011, "Realtime proxy error");
        scheduleRealtimeSettlement(c, tracking);
    });

    return new Response(null, {
        status: 101,
        webSocket: client,
    } as WebSocketResponseInit);
}

async function createRealtimeBillingContext(
    c: Context<Env>,
): Promise<RealtimeBillingContext> {
    const user = c.var.auth.requireUser();
    const rawIp = getRealClientIp(c);
    const clientIp =
        rawIp !== "unknown" ? stripIPv4MappedPrefix(rawIp) : undefined;
    const modelInfo = c.var.model;
    const modelPriceDefinition = getPriceDefinitionForModel(
        modelInfo.definition,
    );
    if (!modelInfo.definition.cost || !modelPriceDefinition) {
        throw new Error(
            `Failed to get price definition for model: ${modelInfo.resolved}`,
        );
    }

    return {
        // requireUser() above proves the id, which the optional field cannot.
        identity: { ...requestIdentity(c.var.auth), userId: user.id },
        apiKeyPollenBalance: c.var.auth.apiKey?.pollenBalance,
        questPollenOnly: c.var.auth.apiKey?.questPollenOnly,
        byopClientKeyId: c.var.auth.apiKey?.byopClientKeyId,
        modelRequested: modelInfo.requested,
        resolvedModelRequested: modelInfo.resolved,
        modelDefinition: modelInfo.definition,
        modelCostDefinition: modelInfo.definition.cost,
        modelPriceDefinition,
        requestId: c.get("requestId"),
        requestPath: getRoutePath(c),
        environment: c.env.ENVIRONMENT,
        ipSubnet: truncateIpToSubnet(clientIp),
        ipHash: await hashIp(clientIp, c.env.BETTER_AUTH_SECRET),
        sessionStartTime: new Date(),
        usage: {},
        cacheUsage: { audioTokens: 0, imageTokens: 0 },
        missingCacheDetailsWarned: false,
        settlementInFlight: false,
        settlementAttempts: 0,
        settled: false,
        deductionAttempted: false,
        funding: false,
    };
}

/**
 * Sets money aside before the provider runs, like every other route, so the
 * balance bounds how many sessions run at once. fundSession grows it.
 */
async function reserveSessionFunds(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Promise<void> {
    const hold = await reserveFunds(
        c,
        requiresPaidBalance(tracking.modelDefinition.paidOnly, true),
        { atLeast: 0 },
    );
    tracking.walletHold = hold && { ...hold, renewedAt: Date.now() };
}

async function releaseSessionHold(
    c: SettlementContext,
    tracking: RealtimeBillingContext,
): Promise<void> {
    const hold = tracking.walletHold;
    tracking.walletHold = undefined;
    // A failed release keeps the hold counting until it expires (HOLD_TTL_SECONDS
    // after creation or its last raise); never hide the caller's error.
    await releaseFunds(c, hold);
}

async function authorizeRealtimeSession(c: Context<Env>): Promise<string> {
    // Prepaid keys share one wallet. A session can overrun its key budget by
    // its last usage report, which would spend other buyers' credit.
    if (isPrepaidKey(c.var.auth.apiKey))
        throw new HTTPException(403, { message: PREPAID_KEY_REFUSAL });
    // Same user, key model and estimated-price balance gates as every other
    // generation route (paidOnly handled by the resolved model definition,
    // backed by the running session hold in reserveSessionFunds/fundSession).
    await requireGenerationAccess(c.var, c.env, false, true);
    return c.var.auth.requireUser().id;
}

export async function handleRealtimeWebSocket(
    c: Context<Env>,
): Promise<Response> {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected Upgrade: websocket", { status: 426 });
    }
    const userId = await authorizeRealtimeSession(c);
    await enforceModelRateLimit(c, {
        id: c.var.model.resolved,
        definition: c.var.model.definition,
        communityEndpoint: c.var.model.communityEndpoint,
    });
    const tracking = await createRealtimeBillingContext(c);
    async function startAdapter(connect: () => Response) {
        await reserveSessionFunds(c, tracking);
        try {
            return connect();
        } catch (error) {
            await releaseSessionHold(c, tracking);
            throw error;
        }
    }

    if (
        c.var.model.resolved === GEMINI_LIVE ||
        c.var.model.resolved === GEMINI_TRANSCRIBE
    ) {
        if (!c.env.GOOGLE_PROJECT_ID) {
            throw new HTTPException(503, {
                message: "Google Vertex realtime provider is not configured.",
            });
        }
        return startAdapter(() =>
            proxyGeminiLive(c, {
                select({ id, definition }) {
                    if (!definition)
                        throw new Error("Missing Gemini Live route pricing");
                    tracking.servingRoute = { id, definition };
                },
                usage: (usage) => addSessionUsage(c, tracking, usage),
                settle: () => scheduleRealtimeSettlement(c, tracking),
                stop: (end) => {
                    tracking.stop = () => end(UNFUNDED_MESSAGE);
                },
            }),
        );
    }
    if (
        c.var.model.resolved === "elevenlabs/scribe-v2-realtime" ||
        c.var.model.resolved === "elevenlabs/scribe-v3-live"
    ) {
        if (!c.env.ELEVENLABS_API_KEY)
            throw new HTTPException(503, {
                message: "ElevenLabs realtime provider is not configured.",
            });
        return startAdapter(() => proxyScribeOpenAIRealtime(c, tracking));
    }

    const elevenModel: string | undefined =
        ELEVEN_REALTIME_MODELS[c.var.model.resolved];
    const model = c.var.model.resolved as AzureRealtimeModelName;
    const directRoute = `${model}:openai`;
    const candidates = fallbackCandidates(c.var.model).filter(
        ({ id }) => id === model || id === directRoute,
    );
    let upstream: WebSocket;
    let deployment: string;
    await reserveSessionFunds(c, tracking);
    try {
        const { result, candidate } = await withModelFallback(
            candidates,
            ({ id }) =>
                elevenModel
                    ? connectElevenRealtime(c, elevenModel)
                    : connectOpenAIRealtime(
                          c,
                          userId,
                          model,
                          id === directRoute,
                      ),
            undefined,
            (candidate) =>
                requirePaidFallbackAccess(
                    c,
                    candidate,
                    tracking.walletHold,
                    false,
                ),
        );
        ({ socket: upstream, deployment } = result);
        tracking.upstreamRequestId = result.requestId;
        if (candidate.id === directRoute && candidate.definition) {
            tracking.servingRoute = {
                id: candidate.id,
                definition: candidate.definition,
            };
        }
    } catch (error) {
        await releaseSessionHold(c, tracking);
        if (
            c.var.skippedPaidFallback ||
            !(error instanceof UpstreamError) ||
            !error.upstreamStatus
        )
            throw error;
        return new Response(error.responseBody, {
            status: error.upstreamStatus,
            headers: {
                "Content-Type":
                    error.upstreamHeaders?.["content-type"] ||
                    "application/json",
                "Cache-Control": "no-store",
            },
        });
    }

    try {
        const proxy =
            "live" in REALTIME_ROUTES[model]
                ? proxyLiveWebSockets
                : proxyRealtimeWebSockets;
        return proxy(c, upstream, tracking, deployment);
    } catch (error) {
        await releaseSessionHold(c, tracking);
        closeSocket(upstream, 1011, "Unable to start realtime session");
        throw error;
    }
}
