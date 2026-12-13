import { getUserBalance, payerBucketToMeter } from "@shared/billing/balance.ts";
import { withByopMarkup } from "@shared/billing/markup.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    handleBalanceDeduction,
    type MarkupResolution,
} from "@shared/billing/track-helpers.ts";
import {
    HOLD_TTL_SECONDS,
    raiseWalletHold,
    releaseWalletHold,
} from "@shared/billing/wallet-holds.ts";
import {
    bytesToHex,
    getRealClientIp,
    hashIp,
    stripIPv4MappedPrefix,
    truncateIpToSubnet,
} from "@shared/client-ip.ts";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { sendToTinybird } from "@shared/events.ts";
import { redactCredentialQueryParams } from "@shared/observability/request-inputs.ts";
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
    releaseApiKeyBudgetReservation,
    requireGenerationAccess,
    requiresPaidBalance,
    reserveApiKeyBudget,
} from "@/utils/generation-access.ts";
import { fallbackCandidates, withModelFallback } from "../fallback.ts";
import { enforceModelRateLimit } from "../utils/model-rate-limit.ts";
import {
    reserveFunds,
    UNSIZED_HOLD,
    type WalletHold,
} from "../utils/wallet-hold.ts";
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
} satisfies Record<
    string,
    {
        endpoint: string;
        deployment: string;
        apiKeyEnv: AzureRealtimeApiKey;
        intent?: "transcription";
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
    // Spread verbatim into the event, so an identity column added to UserData
    // reaches a realtime row without touching this file.
    identity: UserData & { userId: string };
    apiKeyPollenBalance?: number | null;
    questPollenOnly?: boolean;
    apiKeyReservedAmount?: number;
    byopClientKeyId?: string | null;
    modelRequested: string;
    resolvedModelRequested: string;
    modelDefinition: ModelDefinition;
    modelCostDefinition: CostDefinition;
    modelPriceDefinition: PriceDefinition;
    requestId: string;
    requestPath: string;
    environment: string;
    referrerUrl?: string;
    referrerDomain?: string;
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
    /** Set when a Gemini Live client leaves; a turn still open then costs the hold. */
    clientClosed?: boolean;
    /** Turns still open when the Gemini Live client left. */
    openResponses: number;
    /** Ends the session when its hold cannot grow; set by each adapter. */
    stop?: () => void;
};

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
): Promise<{ socket: WebSocket; deployment: string }> {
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
    const endpoint = new URL(
        direct ? "https://api.openai.com/v1/realtime" : route.endpoint,
    );
    if ("intent" in route) {
        endpoint.searchParams.set("intent", route.intent);
    } else {
        endpoint.searchParams.set("model", deployment);
    }
    const response = (await fetch(endpoint.toString(), {
        signal: AbortSignal.timeout(REALTIME_HANDSHAKE_TIMEOUT_MS),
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
    })) as WebSocketResponse;

    const upstreamSocket = response.webSocket;
    if (upstreamSocket) {
        upstreamSocket.binaryType = "arraybuffer";
        return { socket: upstreamSocket, deployment };
    }

    await ensureUpstreamOk(response, endpoint);
    throw new UpstreamError(502, {
        message: "Realtime provider returned no WebSocket.",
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

const REALTIME_HANDSHAKE_TIMEOUT_MS = 10_000;
const REALTIME_DISCONNECT_DRAIN_MS = 15_000;
const MAX_SCRIBE_CHUNK_BASE64_CHARS = 1_400_000;
const MAX_SCRIBE_QUEUE_FRAMES = 512;
const MAX_SCRIBE_QUEUE_BYTES = 8 * 1024 * 1024;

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

    const response = (await fetch(
        buildScribeRealtimeUrl(config, c.var.model.resolved),
        {
            signal: AbortSignal.timeout(REALTIME_HANDSHAKE_TIMEOUT_MS),
            headers: {
                "xi-api-key": apiKey,
                Upgrade: "websocket",
            },
        },
    )) as WebSocketResponse;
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
    validate?: (data: unknown) => string | null,
    onReject?: () => void,
    transform?: (data: unknown) => unknown,
): void {
    source.addEventListener("message", (event) => {
        const error = validate?.(event.data);
        if (error) {
            closeSocket(source, 1008, error);
            closeSocket(target, 1008, error);
            onReject?.();
            return;
        }
        if (isOpen(target)) target.send(transform?.(event.data) ?? event.data);
    });
}

function inspectAudioBase64(
    base64: unknown,
    audioFormat: ScribeAudioFormat,
): { audioSeconds: number } | { error: string } {
    if (typeof base64 !== "string") {
        return { error: "input_audio_buffer.append requires audio." };
    }
    if (base64.length > MAX_SCRIBE_CHUNK_BASE64_CHARS) {
        return {
            error: `input_audio_buffer.append audio chunk exceeds maximum size (${MAX_SCRIBE_CHUNK_BASE64_CHARS} base64 chars).`,
        };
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
 * identity, as every other surface does.
 */
function rewriteSessionModel(
    data: unknown,
    deployment: string,
    publicModel: string,
): unknown {
    const event = asRecord(parseEventData(data));
    const session = asRecord(event.session);
    if (typeof session.model !== "string") return data;
    if (session.model !== deployment) return data;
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

function extractReferrerHeader(c: Context<Env>): {
    referrerUrl?: string;
    referrerDomain?: string;
} {
    const referrerUrl = c.req.header("referer") || undefined;
    if (!referrerUrl) return {};
    try {
        const url = new URL(referrerUrl);
        return {
            referrerUrl: redactCredentialQueryParams(url),
            referrerDomain: url.hostname,
        };
    } catch {
        return {};
    }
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
        referrerUrl: args.tracking.referrerUrl,
        referrerDomain: args.tracking.referrerDomain,
        modelRequested: args.tracking.modelRequested,
        resolvedModelRequested: args.tracking.resolvedModelRequested,
        modelUsed,
        fallbackUsed: modelUsed !== args.tracking.resolvedModelRequested,
        modelProviderUsed: (
            args.tracking.servingRoute?.definition ??
            args.tracking.modelDefinition
        ).provider,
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
        output: { realtimeCache: tracking.cacheUsage },
    });
}

async function settleRealtimeSession(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Promise<void> {
    if (tracking.settled) return;
    tracking.settlementAttempts += 1;

    const usage = positiveEntries(tracking.usage);
    // A Gemini Live turn whose usage never arrived after the client left
    // costs the hold instead of releasing it.
    const unreported = tracking.clientClosed && tracking.openResponses > 0;
    if (!hasPositiveUsage(usage) && !unreported) {
        if (!tracking.deductionAttempted) {
            try {
                await handleBalanceDeduction({
                    db: drizzle(c.env.DB),
                    isBilledUsage: false,
                    userId: tracking.identity.userId,
                    apiKeyId: tracking.identity.apiKeyId,
                    apiKeyPollenBalance: tracking.apiKeyPollenBalance,
                    apiKeyReservedAmount: tracking.apiKeyReservedAmount,
                });
            } finally {
                await releaseSessionHold(c, tracking);
            }
            tracking.deductionAttempted = true;
            c.var.balance.apiKeyReservation = undefined;
        }
        tracking.settled = true;
        return;
    }

    const billing = sessionBilling(tracking, usage);
    const { cost, adjustments } = billing;
    // An unreported turn costs the whole hold, which covers the reported
    // usage plus the reserve set aside for usage not yet reported. Reported
    // usage above the hold is still charged in full. The hold already
    // includes any BYOP markup, so that charge adds none.
    const price = unreported
        ? {
              ...billing.price,
              totalPrice: Math.max(
                  billing.price.totalPrice,
                  tracking.walletHold?.amount ?? 0,
              ),
          }
        : billing.price;
    if (price.totalPrice <= 0) {
        if (!tracking.deductionAttempted) {
            try {
                await handleBalanceDeduction({
                    db: drizzle(c.env.DB),
                    isBilledUsage: false,
                    userId: tracking.identity.userId,
                    apiKeyId: tracking.identity.apiKeyId,
                    apiKeyPollenBalance: tracking.apiKeyPollenBalance,
                    apiKeyReservedAmount: tracking.apiKeyReservedAmount,
                });
            } finally {
                await releaseSessionHold(c, tracking);
            }
            tracking.deductionAttempted = true;
            c.var.balance.apiKeyReservation = undefined;
        }
        tracking.settled = true;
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
            apiKeyReservedAmount: tracking.apiKeyReservedAmount,
            byopClientKeyId: unreported ? null : tracking.byopClientKeyId,
            modelPaidOnly: requiresPaidBalance(
                tracking.modelDefinition.paidOnly,
            ),
            questPollenOnly: tracking.questPollenOnly,
            walletHoldId: tracking.walletHold?.id,
        });
        c.var.balance.apiKeyReservation = undefined;
    }

    const balances = await getUserBalance(db, tracking.identity.userId);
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
        c.get("log").getChild("realtime"),
    );
    tracking.settled = true;
}

const UNFUNDED_MESSAGE = "Session ended: the balance cannot cover more usage.";
// Renew a hold well before its hour ends, so an open session keeps its funds
// and its concurrency slot.
const HOLD_RENEW_MS = (HOLD_TTL_SECONDS / 2) * 1000;

/**
 * A session's hold covers what it has spent plus one more UNSIZED_HOLD. When
 * the balance cannot cover that, or the hold cannot be checked, the session
 * ends, so it overruns its funds by at most the last usage report.
 */
async function fundSession(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Promise<void> {
    const hold = tracking.walletHold;
    if (!hold || tracking.funding) return;
    tracking.funding = true;
    try {
        while (!tracking.deductionAttempted) {
            const spent = withByopMarkup(
                sessionBilling(tracking, positiveEntries(tracking.usage)).price
                    .totalPrice,
                Boolean(c.var.auth.apiKey?.byopMarkupApplies),
            );
            const renew = Date.now() - hold.renewedAt >= HOLD_RENEW_MS;
            if (spent <= hold.amount && !renew) return;
            const amount = Math.max(
                hold.amount,
                roundPollenLedgerAmount(spent + UNSIZED_HOLD),
            );
            const raised = await raiseWalletHold(drizzle(c.env.DB), {
                ...hold,
                userId: tracking.identity.userId,
                amount,
            });
            // Settlement may have taken the hold while this raise ran.
            if (!raised) return stopSession(tracking);
            hold.amount = amount;
            hold.renewedAt = Date.now();
        }
    } catch (error) {
        c.get("log")
            .getChild("realtime")
            .error("Realtime wallet hold not raised: {error}", {
                error: error instanceof Error ? error.message : String(error),
            });
        stopSession(tracking);
    } finally {
        tracking.funding = false;
    }
}

function stopSession(tracking: RealtimeBillingContext): void {
    if (!tracking.deductionAttempted) tracking.stop?.();
}

/** Returns once the session's hold covers the usage, or the session ended. */
function addSessionUsage(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
    usage: Usage,
): Promise<void> {
    addUsage(tracking.usage, usage);
    const funded = fundSession(c, tracking);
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
                !billing.missingCacheDetailsWarned
            ) {
                billing.missingCacheDetailsWarned = true;
                log.warn(
                    "Realtime cached token modality details are missing or incomplete; unmatched cached tokens use the cached-text rate: model={model}",
                    { model: billing.resolvedModelRequested },
                );
            }
            return;
        }

        const transcriptionUsage = extractInputTranscriptionUsage(eventData);
        if (transcriptionUsage) addSessionUsage(c, billing, transcriptionUsage);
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
    const log = c.get("log").getChild("realtime");
    tracking.settlementInFlight = true;
    c.executionCtx.waitUntil(
        settleRealtimeSession(c, tracking)
            .catch((error) => {
                log.error("Realtime session billing failed: {error}", {
                    error:
                        error instanceof Error ? error.message : String(error),
                });
                if (
                    tracking.settled ||
                    tracking.settlementAttempts >= 2 ||
                    (tracking.deductionAttempted && !tracking.deduction)
                ) {
                    return;
                }
                return settleRealtimeSession(c, tracking).catch(
                    (retryError) => {
                        log.error(
                            "Realtime session billing retry failed: {error}",
                            {
                                error:
                                    retryError instanceof Error
                                        ? retryError.message
                                        : String(retryError),
                            },
                        );
                    },
                );
            })
            .finally(() => {
                tracking.settlementInFlight = false;
            }),
    );
}

function wireClose(
    c: Context<Env>,
    source: WebSocket,
    target: WebSocket,
    tracking: RealtimeBillingContext,
): void {
    source.addEventListener("close", (event) => {
        try {
            closeSocket(target, event.code, event.reason);
            if (event.wasClean && source.readyState !== WebSocket.CLOSED) {
                const closeCode = normalizeCloseCode(event.code);
                if (closeCode) source.close(closeCode, event.reason);
                else source.close();
            }
        } finally {
            scheduleRealtimeSettlement(c, tracking);
        }
    });
    source.addEventListener("error", () => {
        try {
            closeSocket(target, 1011, "Realtime proxy error");
            closeSocket(source, 1011, "Realtime proxy error");
        } finally {
            scheduleRealtimeSettlement(c, tracking);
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

    downstream.binaryType = "arraybuffer";
    tracking.stop = () => endUnfundedSession(c, tracking, downstream, upstream);
    collectBillingEvents(c, upstream, tracking);
    forwardMessage(
        downstream,
        upstream,
        (data) => validateClientRealtimeEvent(data, allowTranscription),
        () => scheduleRealtimeSettlement(c, tracking),
        allowTranscription
            ? (data) =>
                  rewriteLiveTranscriptionModel(
                      data,
                      ["openai/gpt-live-transcribe", "gpt-live-transcribe"],
                      deployment,
                  )
            : undefined,
    );
    forwardMessage(
        upstream,
        downstream,
        (data) => validateUpstreamRealtimeEvent(data, allowTranscription),
        () => scheduleRealtimeSettlement(c, tracking),
        allowTranscription
            ? (data) =>
                  rewriteLiveTranscriptionModel(
                      data,
                      deployment,
                      "openai/gpt-live-transcribe",
                  )
            : (data) =>
                  rewriteSessionModel(data, deployment, c.var.model.resolved),
    );
    let pendingTurns = 0;
    let downstreamClosed = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveDrain: (() => void) | null = null;

    const finishDrain = (code = 1000, reason = "") => {
        if (drainTimer !== null) {
            clearTimeout(drainTimer);
            drainTimer = null;
        }
        closeSocket(upstream, code, reason);
        scheduleRealtimeSettlement(c, tracking);
        const done = resolveDrain;
        resolveDrain = null;
        done?.();
    };

    upstream.addEventListener("message", (event) => {
        const eventData = asRecord(parseEventData(event.data));
        const eventType = eventData.type;
        if (
            eventType === "response.created" ||
            eventType === "input_audio_buffer.committed"
        ) {
            pendingTurns += 1;
        } else if (
            eventType === "response.done" ||
            isInputAudioTranscriptionEventType(eventType)
        ) {
            pendingTurns = Math.max(0, pendingTurns - 1);
            if (downstreamClosed && pendingTurns === 0) {
                finishDrain(1000, "Billing drain complete");
            }
        }
    });

    downstream.addEventListener("close", (event) => {
        downstreamClosed = true;
        if (event.wasClean && downstream.readyState !== WebSocket.CLOSED) {
            const closeCode = normalizeCloseCode(event.code);
            if (closeCode) downstream.close(closeCode, event.reason);
            else downstream.close();
        }
        if (pendingTurns > 0 && upstream.readyState === WebSocket.OPEN) {
            c.executionCtx.waitUntil(
                new Promise<void>((resolve) => {
                    resolveDrain = resolve;
                    drainTimer = setTimeout(() => {
                        finishDrain(event.code, event.reason);
                    }, REALTIME_DISCONNECT_DRAIN_MS);
                }),
            );
            return;
        }
        finishDrain(event.code, event.reason);
    });
    downstream.addEventListener("error", () => {
        downstreamClosed = true;
        closeSocket(downstream, 1011, "Realtime proxy error");
        finishDrain(1011, "Realtime proxy error");
    });

    upstream.addEventListener("close", (event) => {
        if (drainTimer !== null) {
            clearTimeout(drainTimer);
            drainTimer = null;
        }
        try {
            closeSocket(downstream, event.code, event.reason);
            if (event.wasClean && upstream.readyState !== WebSocket.CLOSED) {
                const closeCode = normalizeCloseCode(event.code);
                if (closeCode) upstream.close(closeCode, event.reason);
                else upstream.close();
            }
        } finally {
            scheduleRealtimeSettlement(c, tracking);
            const done = resolveDrain;
            resolveDrain = null;
            done?.();
        }
    });
    upstream.addEventListener("error", () => {
        if (drainTimer !== null) {
            clearTimeout(drainTimer);
            drainTimer = null;
        }
        try {
            closeSocket(downstream, 1011, "Realtime proxy error");
            closeSocket(upstream, 1011, "Realtime proxy error");
        } finally {
            scheduleRealtimeSettlement(c, tracking);
            const done = resolveDrain;
            resolveDrain = null;
            done?.();
        }
    });
    downstream.accept({ allowHalfOpen: true });
    upstream.accept({ allowHalfOpen: true });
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
    let queuedBytes = 0;
    const log = c.get("log").getChild("realtime");
    tracking.stop = () => {
        closed = true;
        endUnfundedSession(c, tracking, downstream, upstream);
    };

    const pushQueuedInput = (input: QueuedScribeInput): boolean => {
        if (
            queue.length >= MAX_SCRIBE_QUEUE_FRAMES ||
            queuedBytes + input.payload.length > MAX_SCRIBE_QUEUE_BYTES
        ) {
            closed = true;
            sendRealtimeError(
                downstream,
                "Realtime audio buffer limit exceeded.",
                "rate_limit_error",
            );
            closeSocket(downstream, 1008, "Audio buffer limit exceeded");
            if (upstream)
                closeSocket(upstream, 1008, "Audio buffer limit exceeded");
            scheduleRealtimeSettlement(c, tracking);
            return false;
        }
        queue.push(input);
        queuedBytes += input.payload.length;
        return true;
    };

    const sendQueue = () => {
        const batch = queue.splice(0);
        queuedBytes = 0;
        for (const input of batch) sendQueuedInput(input);
    };
    const sendQueuedInput = (input: QueuedScribeInput) => {
        if (!upstream || !isOpen(upstream)) return;
        // Audio can arrive faster than real time; hold it while the wallet
        // hold grows, so a session overruns its funds by one chunk at most.
        if (tracking.funding) {
            pushQueuedInput(input);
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
            .catch((error) => {
                log.error("Scribe realtime connection failed: {error}", {
                    error:
                        error instanceof Error ? error.message : String(error),
                });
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
        else if (!pushQueuedInput(input)) return;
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
    const referrer = extractReferrerHeader(c);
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
        ...referrer,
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
        openResponses: 0,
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
        requiresPaidBalance(tracking.modelDefinition.paidOnly),
        { atLeast: 0 },
    );
    tracking.walletHold = hold && { ...hold, renewedAt: Date.now() };
    try {
        await reserveApiKeyBudget(c.var, c.env);
    } catch (error) {
        await releaseSessionFunds(c, tracking);
        throw error;
    }
    tracking.apiKeyReservedAmount = c.var.balance.apiKeyReservation?.amount;
}

async function releaseSessionFunds(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Promise<void> {
    await releaseSessionHold(c, tracking);
    await releaseApiKeyBudgetReservation(c.var, c.env);
}

async function releaseSessionHold(
    c: Context<Env>,
    tracking: RealtimeBillingContext,
): Promise<void> {
    const hold = tracking.walletHold;
    tracking.walletHold = undefined;
    if (!hold) return;
    // A failed release locks the hold for its hour; never hide the caller's error.
    await releaseWalletHold(
        drizzle(c.env.DB),
        tracking.identity.userId,
        hold.id,
    ).catch((error) =>
        c
            .get("log")
            .getChild("realtime")
            .error("Realtime wallet hold {holdId} not released: {error}", {
                holdId: hold.id,
                error: error instanceof Error ? error.message : String(error),
            }),
    );
}

async function authorizeRealtimeSession(c: Context<Env>): Promise<string> {
    // Same user, key model and estimated-price balance gates as every other
    // generation route (paidOnly handled by the resolved model definition).
    await requireGenerationAccess(c.var, c.env);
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
            await releaseSessionFunds(c, tracking);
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
                // The client left with a turn in flight: a settlement without
                // that turn's usage charges the hold instead of releasing it.
                abandon: () => {
                    tracking.clientClosed = true;
                    tracking.openResponses = 1;
                },
                // The in-flight turn resolved after the client left, so its
                // usage (if any) reaches the settlement the normal way.
                resume: () => {
                    tracking.openResponses = 0;
                },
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
                connectOpenAIRealtime(c, userId, model, id === directRoute),
        );
        ({ socket: upstream, deployment } = result);
        if (candidate.id === directRoute && candidate.definition) {
            tracking.servingRoute = {
                id: candidate.id,
                definition: candidate.definition,
            };
        }
    } catch (error) {
        await releaseSessionFunds(c, tracking);
        if (!(error instanceof UpstreamError) || !error.upstreamStatus)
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
        return proxyRealtimeWebSockets(c, upstream, tracking, deployment);
    } catch (error) {
        await releaseSessionFunds(c, tracking);
        closeSocket(upstream, 1011, "Unable to start realtime session");
        throw error;
    }
}
