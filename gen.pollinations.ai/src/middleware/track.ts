import { getLogger } from "@logtape/logtape";
import type { ApiKeyType } from "@shared/auth/api-key-creation.ts";
import {
    AUTO_TOP_UP_THRESHOLD_POLLEN,
    LOW_BALANCE_SHARE,
} from "@shared/billing/auto-top-up.ts";
import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { mayOverdraw } from "@shared/billing/internal-automation.ts";
import { MARKUP_PCT } from "@shared/billing/markup.ts";
import {
    isPaidBackup,
    recordQuestBackupSpend,
} from "@shared/billing/quest-backup-budget.ts";
import {
    type CommunityModelRewardResolution,
    handleBalanceDeduction,
    type MarkupResolution,
    paidBalanceBeforeCharge,
    selectCommunityModelReward,
} from "@shared/billing/track-helpers.ts";
import {
    disconnectedAt as callerLeftAt,
    noteDisconnect,
} from "@shared/caller-disconnect.ts";
import {
    getRealClientIp,
    hashIp,
    stripIPv4MappedPrefix,
    truncateIpToSubnet,
} from "@shared/client-ip.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import type { ErrorVariables, UpstreamHeaders } from "@shared/error.ts";
import {
    errorCategory,
    getDefaultErrorMessage,
    getErrorCode,
    remapUpstreamStatus,
    responseErrorCode,
    UPSTREAM_REQUEST_ID_HEADER,
    UpstreamError,
    upstreamRequestId,
} from "@shared/error.ts";
import {
    getTinybirdDatasourceIngestUrl,
    sendErrorEventToTinybird,
    sendToTinybird,
} from "@shared/events.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { PUBLIC_URLS } from "@shared/public-urls.ts";
import {
    type BillingAdjustment,
    type CostDefinition,
    calculateUsageBilling,
    getPriceDefinitionForModel,
    type ModelDefinition,
    type PriceDefinition,
    type PricingInput,
    type Usage,
    type UsageCost,
    type UsagePrice,
} from "@shared/registry/registry.ts";
import {
    FALLBACK_TARGET_HEADER,
    hasExplicitPromptCacheHit,
    MODEL_USED_HEADER,
    openaiUsageToUsage,
    PROMPT_CACHE_TYPE_HEADER,
    PROVIDER_BILLING_HEADERS,
    parseUsageHeaders,
    responsesUsageToUsage,
    USAGE_MISSING_HEADER,
} from "@shared/registry/usage-headers.ts";
import type {
    EventType,
    GenerationEventContentFilterParams,
    TinybirdEvent as InsertGenerationEvent,
} from "@shared/schemas/generation-event.ts";
import {
    contentFilterResultsToEventParams,
    priceToEventParams,
    usageToEventParams,
} from "@shared/schemas/generation-event.ts";
import {
    CompletionUsageSchema,
    type ContentFilterResult,
    ContentFilterResultSchema,
    ContentFilterSeveritySchema,
    ResponseUsageSchema,
} from "@shared/schemas/openai.ts";
import { getRoutePath, removeUnset } from "@shared/util.ts";
import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { drizzle } from "drizzle-orm/d1";
import { EventSourceParserStream } from "eventsource-parser/stream";
import type { HonoRequest } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { mergeContentFilterResults } from "@/content-filter.ts";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
} from "@/image/utils/contentModeration.ts";
import type { AuthVariables } from "@/middleware/auth.ts";
import type { BalanceVariables } from "@/middleware/balance.ts";
import {
    type GenerationCacheVariables,
    hashGenerationCacheIdentity,
} from "@/middleware/generation-cache.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import {
    type ChoiceFinish,
    emptyChatDiagnostic,
    hasChatOutput,
} from "@/text/chat/usage.ts";
import { classifyTextApiError } from "@/text/errors.ts";
import {
    getResponsesEventUsage,
    isResponsesFailure,
    normalizeResponsesTerminalEvent,
} from "@/text/responses/tracking.ts";
import { summarizeStreamForLog } from "@/text/streamSummary.ts";
import { UserImageError } from "@/userImage.ts";
import { generateRandomId, parseBooleanLike } from "@/util.ts";
import { requiresPaidBalance } from "@/utils/generation-access.ts";
import {
    type FallbackAttempt,
    type FallbackCandidate,
    fallbackCandidates,
    upstreamStatus,
} from "../fallback.ts";
import { cloudflare530Code } from "../utils/upstream-response.ts";
import { releaseRequestHold } from "../utils/wallet-hold.ts";

export type ModelUsage = {
    model: string;
    usage: Usage;
    output?: unknown;
    pricingInput?: PricingInput;
};

type ChatOptions = {
    max_tokens?: number;
    max_completion_tokens?: number;
    reasoning_effort?: string;
};

function outputLimit(options: ChatOptions) {
    const n = options.max_tokens ?? options.max_completion_tokens;
    return n && Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff
        ? n
        : undefined;
}

// Never persist caller-controlled strings or provider response text.
function effort(options: ChatOptions) {
    const value = options.reasoning_effort;
    return typeof value === "string" &&
        /^(none|minimal|low|medium|high|xhigh|max)$/.test(value)
        ? value
        : undefined;
}

type RequestTrackingData = {
    chatOptions?: Pick<
        InsertGenerationEvent,
        | "requestedOutputLimit"
        | "effectiveOutputLimit"
        | "requestedReasoningEffort"
        | "effectiveReasoningEffort"
    >;
    modelRequested: string | null;
    resolvedModelRequested: string;
    modelProvider?: string;
    communityEndpointType?: InsertGenerationEvent["communityEndpointType"];
    modelDefinition: ModelDefinition;
    modelCostDefinition: CostDefinition;
    modelPriceDefinition: PriceDefinition;
    streamRequested: boolean;
    /** The wire protocol of a tracked text stream; Chat unless a route says otherwise. */
    streamProtocol?: StreamProtocol;
    disconnect?: { deadline: AbortSignal; held: number };
};

/**
 * Only a protocol's own terminal proves a stream complete: `[DONE]` for Chat
 * (also behind /v1/messages and adapted /v1/responses), a terminal event with
 * valid usage for native Responses.
 */
export type StreamProtocol = "chat" | "responses";

type ResponseTrackingData = {
    responseStatus: number;
    cacheHit: boolean;
    isBilledUsage: boolean;
    fallbackUsed: boolean;
    /** False only on a call that was moved on from; the outcome row leaves it true. */
    isFinal?: boolean;
    modelUsed?: string;
    modelProviderUsed?: string;
    /** The provider's own ID for the call, when it sent one. */
    upstreamRequestId?: string;
    usage?: Usage;
    cost?: UsageCost;
    price?: UsagePrice;
    /** What the serving model charges for this usage; bounds the owner reward. */
    servedPrice?: number;
    // Per-rule provider-cost adjustment breakdown. Absent when no independently
    // knowable provider adjustment was incurred.
    adjustments?: BillingAdjustment[];
    // Effective per-unit price sheet applied at billing time (cost variant
    // merged, multiplier applied). The tracking event records this sheet so
    // recorded rates always reproduce the billed totals.
    priceDefinition?: PriceDefinition;
    // Applied rate sheet; the public model ID stays the same across variants.
    costVariant?: string;
    contentFilterResults?: GenerationEventContentFilterParams;
    // A failure the response status cannot show. Replaces the status-derived
    // error data when the settlement row is emitted.
    errorTracking?: ErrorData;
    streamSummary?: ReturnType<typeof summarizeStreamForLog>;
    chatOutcome?: Pick<
        InsertGenerationEvent,
        | "chatFinishReason"
        | "chatHasOutput"
        | "chatHasToolCall"
        | "reasoningExhausted"
    >;
};

export type TrackVariables = {
    track: {
        modelRequested: string | null;
        resolvedModelRequested: string;
        streamRequested: boolean;
        detachedExecutionTracked?: boolean;
        recordChatOptions?: (
            requested: ChatOptions,
            resolved: ChatOptions,
        ) => void;
        overrideResponseTracking: (
            response: Response,
            streamProtocol?: StreamProtocol,
        ) => void;
        // Service layers register normalized request facts that affect
        // pricing. Consumed once at billing time by selectCostVariant.
        setPricingInput: (input: PricingInput) => void;
        /** Ordered upstream calls; one is marked when it settles the request. */
        attempts: FallbackAttempt[];
    };
    /** The provider's own ID for the call that settled the request. */
    upstreamRequestId?: string;
};

export type TrackEnv = {
    Bindings: CloudflareBindings;
    Variables: ErrorVariables &
        LoggerVariables &
        AuthVariables &
        BalanceVariables &
        TrackVariables &
        ModelVariables &
        GenerationCacheVariables;
};

// Cloudflare stops a request's background work 30 s after the caller leaves.
// A stream whose usage has not arrived by then pays its hold instead.
const DISCONNECTED_USAGE_GRACE_MS = 25_000;
const CLIENT_CLOSED_REQUEST = 499;

export const track = (eventType: EventType) =>
    createMiddleware<TrackEnv>(async (c, next) => {
        const log = getLogger(["hono", "track"]);
        const startTime = new Date();
        const db = drizzle(c.env.DB);

        // Get model from resolveModel middleware
        const modelInfo = c.var.model;
        const requestTracking = await trackRequest(modelInfo, c.req);
        requestTracking.modelRequested =
            c.var.generationExecution?.originalModel ?? modelInfo.requested;
        // Only generate.text answers with an SSE stream. Every other event
        // type returns a file or a JSON envelope, so a stray stream flag
        // (query or body) must never mark the request as streaming — that
        // would skip durable generation coordination and double-generate
        // the identical request.
        if (eventType !== "generate.text") {
            requestTracking.streamRequested = false;
        }

        const rawIp = getRealClientIp(c);
        const clientIp =
            rawIp !== "unknown" ? stripIPv4MappedPrefix(rawIp) : undefined;
        const ipSubnet = truncateIpToSubnet(clientIp);

        const polliClient = c.req
            .header("x-polli-client")
            ?.match(/^cli\/(\d+\.\d+\.\d+)$/);
        const userTracking = {
            ...requestIdentity(c.var.auth),
            polliClientVersion: polliClient?.[1],
        };

        let responseOverride: Response | null = null;
        // What the caller asked for; a provider's response may refine it.
        let pricingInput = requestedPricingInput(c.req);
        /** Filled by the fallback loop; this middleware turns it into rows. */
        const attempts: FallbackAttempt[] = [];

        // Read at emit time: balanceCheckResult is only set once the balance
        // middleware has run.
        const balanceTracking = (): BalanceData => ({
            selectedMeterId: c.var.balance.balanceCheckResult?.selectedMeterId,
            selectedMeterSlug:
                c.var.balance.balanceCheckResult?.selectedMeterSlug,
            balances: c.var.balance.balanceCheckResult?.balances || {},
        });
        let cacheKeyPromise: Promise<string | undefined> | undefined;
        const cacheKeyForTracking = () => {
            if (!cacheKeyPromise) {
                const cache = c.var.generationCache;
                cacheKeyPromise = cache
                    ? hashGenerationCacheIdentity(
                          cache.adapter.storage,
                          cache.key,
                      )
                    : Promise.resolve(undefined);
            }
            return cacheKeyPromise;
        };

        /**
         * The one place a generation row is built and sent.
         *
         * Everything that identifies the request is captured here; callers pass
         * only what differs between a call that failed and the call that
         * settled.
         */
        const emitRow = async (row: {
            startTime: Date;
            endTime: Date;
            attemptStartTime?: Date;
            balanceTracking: BalanceData;
            responseTracking: ResponseTrackingData;
            errorTracking: ErrorData;
            markup?: MarkupResolution | null;
            communityModelReward?: CommunityModelRewardResolution | null;
            billedPrice?: number;
        }): Promise<InsertGenerationEvent> => {
            // Nonpublic models stay out of public stats. A nonpublic model asked
            // for drops the row; a nonpublic fallback that served a public model
            // keeps the row in that model's totals, with its route unnamed.
            const isPrivate = (id: string | undefined) =>
                fallbackCandidates(modelInfo).some(
                    (candidate) =>
                        candidate.communityEndpoint !== undefined &&
                        candidate.communityEndpoint.visibility !== "public" &&
                        candidate.id === id,
                );
            const event = createTrackingEvent({
                id: generateRandomId(),
                requestId: c.get("requestId"),
                requestPath:
                    c.var.generationExecution?.originalPath ?? getRoutePath(c),
                environment: c.env.ENVIRONMENT,
                eventType,
                ipSubnet,
                ipHash: await hashIp(clientIp, c.env.BETTER_AUTH_SECRET),
                userTracking,
                requestTracking,
                startTime: row.startTime,
                endTime: row.endTime,
                attemptStartTime: row.attemptStartTime,
                balanceTracking: row.balanceTracking,
                responseTracking: row.responseTracking,
                cacheKey: await cacheKeyForTracking(),
                errorTracking: row.errorTracking,
                markup: row.markup ?? null,
                communityModelReward: row.communityModelReward ?? null,
                billedPrice: row.billedPrice ?? 0,
                privateModel: isPrivate(requestTracking.resolvedModelRequested),
                privateRoute: isPrivate(row.responseTracking.modelUsed),
            });
            await sendToTinybird(
                event,
                c.env.TINYBIRD_INGEST_URL,
                c.env.TINYBIRD_INGEST_TOKEN,
                log,
            );
            return event;
        };

        c.set("track", {
            modelRequested: requestTracking.modelRequested,
            resolvedModelRequested: requestTracking.resolvedModelRequested,
            streamRequested: requestTracking.streamRequested,
            recordChatOptions(requested, resolved) {
                requestTracking.chatOptions = {
                    requestedOutputLimit: outputLimit(requested),
                    effectiveOutputLimit: outputLimit(resolved),
                    requestedReasoningEffort: effort(requested),
                    effectiveReasoningEffort: effort(resolved),
                };
            },
            overrideResponseTracking: (
                response: Response,
                streamProtocol?: StreamProtocol,
            ) => {
                responseOverride = response;
                requestTracking.streamProtocol = streamProtocol;
            },
            setPricingInput: (input: PricingInput) => {
                pricingInput = { ...pricingInput, ...input };
            },
            attempts,
        });

        // A caller that disconnects cancels whatever the request still
        // awaits. The handler holds wallet funds while it waits for the
        // provider, so it keeps running until the hold is settled or
        // released below; otherwise the hold blocks the account until it
        // expires.
        const handled = next();
        c.executionCtx.waitUntil(handled.catch(() => {}));
        await handled;

        // Audio and embeddings handlers return only a Response, so they pass
        // the provider's ID on an internal header.
        const headerRequestId = c.res.headers.get(UPSTREAM_REQUEST_ID_HEADER);
        if (headerRequestId) {
            c.set("upstreamRequestId", headerRequestId);
            c.header(UPSTREAM_REQUEST_ID_HEADER, undefined);
        }

        // Detached execution already tracked the provider failure. The outer
        // caller only receives that captured result and must not emit it again.
        if (c.var.track.detachedExecutionTracked) return;

        let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
        let disconnectedAt: number | undefined;
        let billingStarted = false;
        c.executionCtx.waitUntil(
            (async () => {
                const userId = userTracking.userId;
                if (!userId) return;

                const finalAttempt = attempts.find(
                    (attempt) => attempt.settled,
                );
                const finalCandidate =
                    finalAttempt?.candidate ?? fallbackCandidates(modelInfo)[0];
                const billingModel = modelInfo.requested.includes(",")
                    ? (finalCandidate.entry ?? modelInfo)
                    : modelInfo;

                // Routes attach telemetry headers (x-moderation-*, cache
                // status) to the final response AFTER the override is
                // captured, so read the body from the override but headers
                // from c.res — keeping the override's content-type since it
                // describes the body that usage extraction parses.
                const response = responseOverride
                    ? withFinalResponseHeaders(responseOverride, c.res)
                    : responseForTracking(c.res);
                if (
                    c.var.walletHold &&
                    c.res.body &&
                    response.headers
                        .get("content-type")
                        ?.includes("text/event-stream") &&
                    response.headers.get("x-cache") !== "HIT"
                ) {
                    const deadline = new AbortController();
                    requestTracking.disconnect = {
                        deadline: deadline.signal,
                        // The hold includes an app's markup, which
                        // settlement adds back for the app's owner.
                        held:
                            c.var.walletHold.amount /
                            (c.var.auth?.apiKey?.byopMarkupApplies
                                ? 1 + MARKUP_PCT
                                : 1),
                    };
                    // An upstream failure also cancels, but then tracking
                    // fails first and clears the timer.
                    const client = c.res.body.pipeThrough(
                        new TransformStream<Uint8Array, Uint8Array>({
                            cancel() {
                                // A body-only cancel leaves the signal
                                // untouched: record it for the D1 retry
                                // deadline, settlement's included.
                                noteDisconnect(c.req.raw.signal);
                                if (billingStarted) return;
                                disconnectedAt = Date.now();
                                disconnectTimer = setTimeout(
                                    () => deadline.abort(),
                                    DISCONNECTED_USAGE_GRACE_MS,
                                );
                            },
                        }),
                    );
                    c.res = new Response(client, c.res);
                }
                // Catalog routes retain their listing's quote. A caller-listed
                // alternate is charged at its own price and balance rules.
                // Emitted only after the response above is captured: any
                // await before that clone lets the body start streaming, and
                // cloning a locked stream throws.
                // One row per call that was moved on from. The failure that
                // ended the request is not among them: it is the response, and
                // the settlement row below carries it — under the name only the
                // loop can supply. So a request emits one row per upstream call.
                const servedHold = c.var.walletHold;
                let failedBackupCost = 0;
                for (const attempt of attempts) {
                    if (attempt.settled) continue;
                    const model = attempt.candidate.id;
                    const status = failedAttemptStatus(attempt.error);
                    const unbilled = trackUnbilledTextUsage(
                        eventType,
                        requestTracking,
                        attempt.candidate,
                        attempt.error,
                        pricingInput,
                    );
                    if (
                        servedHold?.questBackup &&
                        isPaidBackup(
                            attempt.candidate.definition,
                            billingModel.definition,
                        )
                    )
                        failedBackupCost += unbilled.cost?.totalCost ?? 0;
                    // Not awaited: reading usage must not wait on these.
                    c.executionCtx.waitUntil(
                        emitRow({
                            startTime: attempt.startedAt,
                            endTime: attempt.endedAt,
                            attemptStartTime: attempt.startedAt,
                            balanceTracking: balanceTracking(),
                            responseTracking: {
                                ...unbilled,
                                responseStatus: status,
                                cacheHit: false,
                                isBilledUsage: false,
                                isFinal: false,
                                fallbackUsed:
                                    model !==
                                    requestTracking.resolvedModelRequested,
                                modelUsed: model,
                                modelProviderUsed:
                                    attempt.candidate.definition?.provider ??
                                    requestTracking.modelProvider,
                                upstreamRequestId: errorUpstreamRequestId(
                                    attempt.error,
                                ),
                            },
                            errorTracking: collectErrorData(
                                status,
                                attempt.error instanceof Error
                                    ? attempt.error
                                    : undefined,
                            ),
                        }),
                    );
                }
                const tracked = await trackResponse(
                    eventType,
                    requestTracking,
                    response,
                    finalCandidate,
                    pricingInput,
                    c.get("error"),
                );
                // How long usage takes after the caller leaves decides whether
                // the hold fallback is enough.
                if (disconnectedAt) {
                    log.info(
                        "Stream usage resolved {ms} ms after the caller left, estimated={estimated}",
                        {
                            ms: Date.now() - disconnectedAt,
                            estimated:
                                tracked.responseStatus ===
                                CLIENT_CLOSED_REQUEST,
                        },
                    );
                }
                // No provider was called: one of our own steps (balance check,
                // wallet hold, generation coordination) failed first. Record
                // it as ours, not as a failure of the model's primary provider.
                // Every tracked route records its provider calls in `attempts`.
                const responseTracking =
                    attempts.length === 0 && !response.ok
                        ? {
                              ...tracked,
                              modelUsed: undefined,
                              modelProviderUsed: "pollinations",
                          }
                        : {
                              ...tracked,
                              upstreamRequestId:
                                  c.var.upstreamRequestId ??
                                  errorUpstreamRequestId(c.get("error")),
                          };
                if (responseTracking.cacheHit) return;
                // trackResponse consumes SSE text and the JSON bodies it reads
                // (not timestamped TTS), so for those endTime marks actual
                // response completion — not time-to-first-byte. Tracking never reads binary media;
                // a new one is billed once stored, so endTime includes the
                // storage write.
                const endTime = new Date();

                // Deduct payer + credit dev before emitting the event so billing
                // telemetry reflects the committed ledger state.
                const balanceDb = db as unknown as Parameters<
                    typeof handleBalanceDeduction
                >[0]["db"];
                let markup: MarkupResolution | null = null;
                let payerBucket: Awaited<
                    ReturnType<typeof handleBalanceDeduction>
                >["payerBucket"] = null;
                let communityModelReward: CommunityModelRewardResolution | null =
                    null;
                let billedPrice = 0;
                let packBalanceBeforeCharge: number | null = null;
                let shouldRunAutoTopUp = false;
                billingStarted = true;
                try {
                    const requestedCommunityEndpoint =
                        billingModel.communityEndpoint;
                    const servedCommunityEndpoint =
                        finalCandidate.communityEndpoint;
                    const deduction = await handleBalanceDeduction({
                        db: balanceDb,
                        isBilledUsage: responseTracking.isBilledUsage,
                        totalPrice: responseTracking.price?.totalPrice,
                        userId,
                        apiKeyId: c.var.auth?.apiKey?.id,
                        // A legacy API request reserved no key budget, so
                        // none is charged against it either.
                        apiKeyPollenBalance: mayOverdraw(
                            userId,
                            c.var.auth?.apiKey?.id,
                            finalCandidate.id,
                        )
                            ? undefined
                            : c.var.auth?.apiKey?.pollenBalance,
                        byopClientKeyId: c.var.auth?.apiKey?.byopClientKeyId,
                        // Without a hold (a free model, an agent's own
                        // price) the usual Quest-then-Paid order applies.
                        modelPaidOnly: requiresPaidBalance(
                            billingModel.definition.paidOnly,
                            true,
                        ),
                        questPollenOnly: c.var.auth?.apiKey?.questPollenOnly,
                        walletHoldId: servedHold?.id,
                        // A private endpoint only earns a reward when it backs
                        // its owner's public listing. Cross-owner private
                        // fallbacks are rejected when the fallback is linked.
                        communityModelReward: selectCommunityModelReward(
                            requestedCommunityEndpoint,
                            servedCommunityEndpoint,
                            responseTracking.servedPrice,
                        ),
                    });
                    // A settled hold is gone, so it needs no release below.
                    if (servedHold && deduction.payerBucket)
                        c.set("walletHold", undefined);
                    markup = deduction.markup;
                    communityModelReward = deduction.communityModelReward;
                    payerBucket = deduction.payerBucket;
                    billedPrice = deduction.billedPrice;
                    const totalPrice = responseTracking.price?.totalPrice ?? 0;
                    const packBalance = deduction.postDeductionPackBalance;
                    packBalanceBeforeCharge =
                        paidBalanceBeforeCharge(deduction);
                    const lowBalanceThreshold =
                        deduction.lastPackPollen == null
                            ? null
                            : LOW_BALANCE_SHARE * deduction.lastPackPollen;
                    // Enter refills the balance when auto top-up is on. Without
                    // it, Enter emails the user, so also call it on the charge
                    // that takes the balance below a share of their last pack.
                    if (
                        totalPrice > 0 &&
                        payerBucket === "pack" &&
                        packBalance != null &&
                        ((lowBalanceThreshold != null &&
                            packBalance < lowBalanceThreshold &&
                            packBalance + billedPrice >= lowBalanceThreshold) ||
                            (packBalance <= AUTO_TOP_UP_THRESHOLD_POLLEN &&
                                (await isAutoTopUpConfigured(db, userId))))
                    ) {
                        shouldRunAutoTopUp = true;
                    }
                } catch {
                    log.error(
                        "Billing deduction failed after response; continuing tracking",
                    );
                }
                // One reservation covers the whole backup chain. Providers can
                // charge for empty completions even when the caller owes nothing.
                if (servedHold?.questBackup) {
                    const reserved = servedHold.questBackup;
                    // Releasing an unbilled wallet hold must not refund this twice.
                    servedHold.questBackup = undefined;
                    const finalCost = isPaidBackup(
                        finalCandidate.definition,
                        billingModel.definition,
                    )
                        ? (responseTracking.cost?.totalCost ??
                          // Keep the estimate for a billed disconnect with no usage.
                          (responseTracking.isBilledUsage
                              ? reserved.amount
                              : 0))
                        : 0;
                    await recordQuestBackupSpend(
                        db,
                        failedBackupCost + finalCost - reserved.amount,
                        reserved.day,
                    ).catch((error) =>
                        log.error("Quest backup spend not recorded: {error}", {
                            error: String(error),
                        }),
                    );
                }
                // An unsettled hold is released before the Tinybird events:
                // a slow ingest must not run past Cloudflare's cutoff with the
                // hold still out.
                await releaseRequestHold(c);
                const admission = balanceTracking();
                const committedBalanceTracking = payerBucket
                    ? {
                          ...admission,
                          ...payerBucketToMeter(payerBucket),
                          ...(packBalanceBeforeCharge != null && {
                              balances: {
                                  ...admission.balances,
                                  "v1:meter:pack": packBalanceBeforeCharge,
                              },
                          }),
                      }
                    : admission;

                if (
                    responseTracking.chatOutcome &&
                    (disconnectedAt != null ||
                        c.req.raw.signal.aborted ||
                        callerLeftAt(c.req.raw.signal) != null)
                ) {
                    responseTracking.chatOutcome.reasoningExhausted = false;
                }
                const finalEvent = await emitRow({
                    startTime,
                    endTime,
                    // Keep request timing intact; route timing starts at the
                    // settled attempt and includes consumption of its stream.
                    attemptStartTime: finalAttempt?.startedAt,
                    balanceTracking: committedBalanceTracking,
                    responseTracking,
                    markup,
                    communityModelReward,
                    billedPrice,
                    errorTracking:
                        responseTracking.errorTracking ??
                        collectErrorData(
                            response.status,
                            c.get("error"),
                            !!modelInfo.communityEndpoint,
                        ),
                });

                if (
                    responseTracking.errorTracking &&
                    responseTracking.responseStatus >= 500
                ) {
                    const code =
                        responseTracking.errorTracking.errorResponseCode;
                    await sendErrorEventToTinybird(
                        {
                            timestamp: endTime.toISOString(),
                            kind: "server_error",
                            severity: "error",
                            request_id: finalEvent.requestId,
                            environment: finalEvent.environment,
                            route_path: finalEvent.requestPath,
                            method: c.req.method,
                            status: responseTracking.responseStatus,
                            duration_ms:
                                endTime.getTime() - startTime.getTime(),
                            error_code: code,
                            error_class: streamErrorClass(code),
                            message: responseTracking.streamSummary
                                ? JSON.stringify(responseTracking.streamSummary)
                                : code,
                            upstream_status: response.status,
                            edge_colo: (
                                c.req.raw as Request & {
                                    cf?: { colo?: string };
                                }
                            ).cf?.colo,
                            model_requested:
                                finalEvent.modelRequested ?? undefined,
                            resolved_model_requested:
                                finalEvent.resolvedModelRequested,
                            user_id: finalEvent.userId,
                            user_tier: finalEvent.userTier,
                            api_key_id: finalEvent.apiKeyId,
                        },
                        getTinybirdDatasourceIngestUrl(
                            c.env.TINYBIRD_INGEST_URL,
                            "error_event",
                        ),
                        c.env.TINYBIRD_INGEST_TOKEN,
                        log,
                    );
                }

                log.trace(
                    [
                        "Tracking event:",
                        "  isBilledUsage={event.isBilledUsage}",
                        "  balances[v1:meter:tier]={event.balances[v1:meter:tier]}",
                        "  balances[v1:meter:pack]={event.balances[v1:meter:pack]}",
                        '  selectedMeterSlug="{event.selectedMeterSlug}"',
                        "  totalCost={event.totalCost}",
                        "  totalPrice={event.totalPrice}",
                        "  devPrice={event.devPrice}",
                        "  communityModelRewardRate={event.communityModelRewardRate}",
                        "  communityModelRewardAmount={event.communityModelRewardAmount}",
                    ].join("\n"),
                    { event: finalEvent },
                );

                if (shouldRunAutoTopUp) {
                    await triggerAutoTopUp(c.env, userId, log);
                }
            })().finally(() => {
                clearTimeout(disconnectTimer);
                return releaseRequestHold(c);
            }),
        );
    });

async function isAutoTopUpConfigured(
    db: DrizzleD1Database,
    userId: string,
): Promise<boolean> {
    const [user] = await db
        .select({
            enabled: userTable.autoTopUpEnabled,
            amountUsd: userTable.autoTopUpAmountUsd,
        })
        .from(userTable)
        .where(eq(userTable.id, userId))
        .limit(1);

    if (!user?.enabled || user.amountUsd == null) {
        return false;
    }

    return true;
}

async function triggerAutoTopUp(
    env: CloudflareBindings,
    userId: string,
    log: ReturnType<typeof getLogger>,
): Promise<void> {
    try {
        const response = await env.ENTER.fetch(
            `${PUBLIC_URLS.enter.production}/api/stripe/auto-top-up/trigger`,
            {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${env.PLN_ENTER_TOKEN}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    userId,
                    environment: env.ENVIRONMENT,
                }),
            },
        );

        if (!response.ok) {
            log.warn("Auto top-up trigger failed for user {userId}", {
                userId,
                status: response.status,
            });
        }
    } catch {
        log.warn("Auto top-up trigger errored for user {userId}", { userId });
    }
}

async function trackRequest(
    modelInfo: ModelVariables["model"],
    request: HonoRequest,
): Promise<RequestTrackingData> {
    // Model is already resolved by the resolveModel middleware
    const modelRequested = modelInfo.requested;
    const resolvedModelRequested = modelInfo.resolved;

    const modelDefinition = modelInfo.definition;
    const modelProvider = modelDefinition.provider;
    const modelCostDefinition = modelDefinition.cost;
    const modelPriceDefinition = getPriceDefinitionForModel(modelDefinition);
    if (!modelCostDefinition || !modelPriceDefinition) {
        throw new Error(
            `Failed to get price definition for model: ${resolvedModelRequested}`,
        );
    }
    const streamRequested = await extractStreamRequested(request);

    return {
        modelRequested,
        resolvedModelRequested,
        modelProvider,
        communityEndpointType: modelInfo.communityEndpoint?.type,
        modelDefinition,
        modelCostDefinition,
        modelPriceDefinition,
        streamRequested,
    };
}

// Tracking overrides capture the upstream body before route handlers attach
// telemetry headers to the final response. Combine the override body with the
// final headers so header-based extraction (moderation, cache) stays intact.
function withFinalResponseHeaders(
    override: Response,
    final: Response,
): Response {
    const headers = new Headers(final.headers);
    const contentType = override.headers.get("content-type");
    if (contentType) {
        headers.set("content-type", contentType);
    }
    // A route can keep usage out of the reply and hand it only to tracking.
    for (const [name, value] of override.headers) {
        if (name.startsWith("x-usage-") && !headers.has(name))
            headers.set(name, value);
    }
    return new Response(override.body, {
        status: override.status,
        headers,
    });
}

/** Clone only a body tracking reads: an unread clone buffers all of it. */
function responseForTracking(response: Response): Response {
    const contentType = response.headers.get("content-type") || "";
    // Failed bodies and cache hits are never read. Timestamped TTS JSON holds
    // the whole audio; it bills from usage headers.
    const readsBody =
        response.ok &&
        response.headers.get("x-cache") !== "HIT" &&
        response.headers.get("x-pollinations-response-format") !==
            "audio-with-timestamps" &&
        (contentType.includes("text/event-stream") ||
            contentType.includes("application/json"));
    return readsBody ? response.clone() : new Response(null, response);
}

/** A model list is priced at the model that ran; one model at its own price. */
function quotedModel(
    request: RequestTrackingData,
    candidate: FallbackCandidate,
): ModelDefinition {
    return request.modelRequested?.includes(",")
        ? (candidate.definition ?? request.modelDefinition)
        : request.modelDefinition;
}

const FailedTextUsageSchema = CompletionUsageSchema.transform(
    openaiUsageToUsage,
).or(ResponseUsageSchema.transform(responsesUsageToUsage));

function trackUnbilledTextUsage(
    eventType: EventType,
    request: RequestTrackingData,
    candidate: FallbackCandidate,
    error: unknown,
    input?: PricingInput,
): Partial<ResponseTrackingData> {
    if (eventType !== "generate.text" || !(error instanceof Error)) return {};

    // Retried attempts carry the service error directly. The final failure
    // wraps it as the cause of an UpstreamError.
    const cause = error instanceof UpstreamError ? error.cause : error;
    let output: { usage?: unknown } | undefined;
    if (cause instanceof Error && "unbilledUsage" in cause) {
        output = { usage: cause.unbilledUsage };
    } else if (
        "responseBody" in error &&
        typeof error.responseBody === "string"
    ) {
        try {
            output = JSON.parse(error.responseBody);
        } catch {
            return {};
        }
    } else {
        return {};
    }
    const parsed = FailedTextUsageSchema.safeParse(output?.usage);
    if (!parsed.success) return {};
    const usage = parsed.data;
    return {
        usage,
        ...calculateUsageBilling({
            model: request.resolvedModelRequested,
            usage,
            servedBy: candidate.definition ?? request.modelDefinition,
            quotedBy: quotedModel(request, candidate),
            output,
            input: {
                ...input,
                hasExplicitCacheHit: hasExplicitPromptCacheHit(output?.usage),
            },
        }),
    };
}

export async function trackResponse(
    eventType: EventType,
    requestTracking: RequestTrackingData,
    response: Response,
    candidate: FallbackCandidate,
    pricingInput?: PricingInput,
    error?: unknown,
): Promise<ResponseTrackingData> {
    const log = getLogger(["hono", "track", "response"]);
    const { resolvedModelRequested } = requestTracking;
    const quotedBy = quotedModel(requestTracking, candidate);
    const modelUsed = candidate.id || resolvedModelRequested;
    const modelProviderUsed =
        candidate.definition?.provider ?? requestTracking.modelProvider;
    const cacheHit = response.headers.get("x-cache") === "HIT";
    const fallbackUsed =
        modelUsed !== resolvedModelRequested || parseFallbackUsed(response);
    const notBilled = (
        extra?: Partial<ResponseTrackingData>,
    ): ResponseTrackingData => ({
        responseStatus: response.status,
        cacheHit,
        isBilledUsage: false,
        fallbackUsed,
        modelProviderUsed,
        ...extra,
    });

    // Record the exact attempted registry ID, not the provider's model name.
    // Cache hits made no upstream attempt and must not claim one.
    if (cacheHit) {
        return notBilled();
    }
    if (!response.ok) {
        // A failure the provider charged for is billed from the usage it
        // reported.
        const billed = error instanceof UpstreamError ? error : undefined;
        const usage = billed?.billedUsage;
        const billing =
            usage && !isImplausibleProxyUsage(eventType, candidate, usage)
                ? calculateUsageBilling({
                      model: resolvedModelRequested,
                      usage,
                      servedBy:
                          candidate.definition ??
                          requestTracking.modelDefinition,
                      quotedBy,
                      output: billed?.billedOutput,
                      input: {
                          ...pricingInput,
                          ...billed?.billedPricingInput,
                      },
                  })
                : undefined;
        if (!billing || isOverProxyCallPrice(eventType, candidate, billing)) {
            return notBilled({
                modelUsed,
                ...trackUnbilledTextUsage(
                    eventType,
                    requestTracking,
                    candidate,
                    error,
                    pricingInput,
                ),
            });
        }
        return {
            responseStatus: response.status,
            cacheHit,
            isBilledUsage: true,
            fallbackUsed,
            ...billing,
            modelUsed,
            modelProviderUsed,
            usage,
        };
    }

    // Verify the response content-type matches the expected output before
    // billing. Don't bill (or attempt usage extraction) when upstream returns
    // an unexpected content-type — e.g. a JSON/text error body with HTTP 200,
    // or JSON for a stream: true request.
    const contentType = response.headers.get("content-type") || "";
    const contentTypeGuard = getContentTypeGuard(
        eventType,
        requestTracking,
        response,
    );
    if (contentTypeGuard && !contentTypeGuard.isExpected(contentType)) {
        log.warn(
            "Unexpected content-type for billing for model {model} (kind={kind})",
            {
                model: resolvedModelRequested,
                kind: contentTypeGuard.kind,
            },
        );
        return notBilled({ modelUsed });
    }

    const { modelUsage, output, contentFilterResults, upstreamReset } =
        await extractUsageAndContentFilterResults(
            eventType,
            requestTracking,
            response,
        );
    const billingInput = modelUsage?.pricingInput
        ? { ...pricingInput, ...modelUsage.pricingInput }
        : pricingInput;
    const finishError =
        eventType === "generate.text"
            ? finishReasonError(output, !!modelUsage)
            : undefined;
    if (finishError) {
        // Keep the proxy response untouched; only billing and health reflect
        // the upstream protocol's explicit terminal failure.
        const usage = modelUsage?.usage ?? {};
        return {
            responseStatus: finishError.status,
            cacheHit,
            isBilledUsage: false,
            fallbackUsed,
            ...calculateUsageBilling({
                model: resolvedModelRequested,
                usage,
                servedBy:
                    candidate.definition ?? requestTracking.modelDefinition,
                quotedBy,
                output: modelUsage?.output ?? output,
                input: billingInput,
            }),
            modelUsed,
            modelProviderUsed,
            usage,
            contentFilterResults,
            errorTracking: {
                errorResponseCode:
                    finishError.code ??
                    (finishError.status === CONTENT_POLICY_STATUS
                        ? CONTENT_POLICY_ERROR_CODE
                        : "upstream_finish_reason_error"),
                errorMessage:
                    finishError.code ??
                    (finishError.status === CONTENT_POLICY_STATUS
                        ? "Upstream rejected generation for content policy"
                        : "Upstream ended generation with finish_reason=error"),
            },
            streamSummary: summarizeStreamForLog(output),
        };
    }
    if (!modelUsage) {
        // A provider that reset before its terminal failed; the hold estimate
        // is only for one still silent at the deadline.
        if (requestTracking.disconnect?.deadline.aborted && !upstreamReset) {
            const price = { totalPrice: requestTracking.disconnect.held };
            if (isOverProxyCallPrice(eventType, candidate, { price })) {
                return notBilled({
                    responseStatus: CLIENT_CLOSED_REQUEST,
                    modelUsed,
                    errorTracking: { errorResponseCode: "client_disconnected" },
                });
            }
            return {
                responseStatus: CLIENT_CLOSED_REQUEST,
                cacheHit,
                isBilledUsage: true,
                fallbackUsed,
                modelUsed,
                modelProviderUsed,
                price,
                errorTracking: { errorResponseCode: "client_disconnected" },
            };
        }
        log.error("Failed to extract model usage for model {model}", {
            model: resolvedModelRequested,
        });
        // Missing token usage must never fabricate token charges, but some
        // provider fees are independently knowable from the request/response
        // (for example, Perplexity's flat per-request search fee).
        const adjustmentOnlyBilling = calculateUsageBilling({
            model: resolvedModelRequested,
            usage: {},
            servedBy: candidate.definition ?? requestTracking.modelDefinition,
            quotedBy,
            output,
            input: pricingInput,
        });
        if (eventType === "generate.text") {
            // Usage is required by both text protocols. The HTTP stream may
            // already be 200, but an incomplete generation is not a success.
            // Retain independently knowable provider fees, never charge the user.
            return {
                ...notBilled(),
                ...adjustmentOnlyBilling,
                responseStatus: 502,
                modelUsed,
                usage: {},
                contentFilterResults,
                errorTracking: upstreamReset
                    ? {
                          errorResponseCode: "upstream_stream_error",
                          errorMessage:
                              "Provider stream reset before its terminal usage",
                      }
                    : {
                          errorResponseCode: "usage_missing",
                          errorMessage: "Provider omitted valid usage",
                      },
                streamSummary: summarizeStreamForLog(output),
            };
        }
        const hasKnownProviderCost = adjustmentOnlyBilling.cost.totalCost > 0;
        const hasBillablePrice = adjustmentOnlyBilling.price.totalPrice > 0;
        if (hasKnownProviderCost || hasBillablePrice) {
            return {
                responseStatus: response.status,
                cacheHit,
                isBilledUsage: hasBillablePrice,
                fallbackUsed,
                ...adjustmentOnlyBilling,
                modelUsed,
                modelProviderUsed,
                usage: {},
                contentFilterResults,
            };
        }
        return notBilled({
            contentFilterResults,
            modelUsed,
        });
    }
    // Provider cost follows the serving route; price follows its caller choice.
    const billing = isImplausibleProxyUsage(
        eventType,
        candidate,
        modelUsage.usage,
    )
        ? undefined
        : calculateUsageBilling({
              model: resolvedModelRequested,
              usage: modelUsage.usage,
              servedBy: candidate.definition ?? requestTracking.modelDefinition,
              quotedBy,
              output: modelUsage.output,
              input: billingInput,
          });
    if (!billing || isOverProxyCallPrice(eventType, candidate, billing)) {
        return notBilled({
            responseStatus: 502,
            modelUsed,
            usage: {},
            contentFilterResults,
            errorTracking: {
                errorResponseCode: "usage_invalid",
                errorMessage: "Community provider reported implausible usage",
            },
        });
    }
    const {
        cost,
        price,
        adjustments,
        servedPrice,
        priceDefinition,
        costVariant,
    } = billing;
    const chatOutcome: ResponseTrackingData["chatOutcome"] =
        eventType === "generate.text" &&
        response.status === 200 &&
        requestTracking.chatOptions &&
        modelUsed === "deepseek/deepseek-v4.1-flash-1017" &&
        modelUsed === resolvedModelRequested &&
        modelProviderUsed === "azure"
            ? {}
            : undefined;
    const errorTracking =
        eventType === "generate.text"
            ? (zeroUsageNote(
                  modelProviderUsed,
                  modelUsage.usage,
                  modelUsage.output,
              ) ?? emptyAnswerNote(modelUsage.output, chatOutcome))
            : undefined;
    if (chatOutcome) {
        const reasoning = modelUsage.usage.completionReasoningTokens ?? 0;
        const limit = requestTracking.chatOptions?.effectiveOutputLimit;
        chatOutcome.reasoningExhausted =
            !chatOutcome.chatHasOutput &&
            chatOutcome.chatFinishReason === "length" &&
            errorTracking?.errorMessage === "chat_empty_length" &&
            reasoning > 0 &&
            (!limit || reasoning === limit) &&
            !modelUsage.usage.completionTextTokens &&
            !modelUsage.usage.completionAudioTokens &&
            !modelUsage.usage.completionImageTokens &&
            requestTracking.chatOptions?.effectiveReasoningEffort !== "none";
    }
    return {
        responseStatus: response.status,
        cacheHit,
        isBilledUsage: true,
        fallbackUsed,
        cost,
        price,
        servedPrice,
        adjustments,
        priceDefinition,
        costVariant,
        modelUsed,
        modelProviderUsed,
        usage: modelUsage.usage,
        contentFilterResults,
        errorTracking,
        chatOutcome,
    };
}

// A community proxy reports its own usage and its owner earns from it, so a
// text call that claims more than this, summed over every prompt and every
// completion bucket, or that costs more than this in dollars, is never charged.
const MAX_PROXY_PROMPT_TOKENS = 2_000_000;
const MAX_PROXY_COMPLETION_TOKENS = 200_000;
const MAX_PROXY_CALL_PRICE = 5;

const isProxyText = (eventType: EventType, candidate: FallbackCandidate) =>
    eventType === "generate.text" &&
    candidate.communityEndpoint?.type === "proxy";

// The caller pays the quoted price, and the owner's reward follows the served
// one. After a fallback they differ, so both are checked. An app's markup goes to
// the app's owner and comes on top.
function isOverProxyCallPrice(
    eventType: EventType,
    candidate: FallbackCandidate,
    {
        price,
        servedPrice = 0,
    }: { price: { totalPrice: number }; servedPrice?: number },
): boolean {
    return (
        isProxyText(eventType, candidate) &&
        Math.max(price.totalPrice, servedPrice) > MAX_PROXY_CALL_PRICE
    );
}

function isImplausibleProxyUsage(
    eventType: EventType,
    candidate: FallbackCandidate,
    usage: Usage,
): boolean {
    if (!isProxyText(eventType, candidate)) return false;
    let prompt = 0;
    let completion = 0;
    for (const [type, amount] of Object.entries(usage)) {
        // Checked before it is summed: a negative count would cancel a large
        // one, and text that reads as a number ("0x1") would turn the sum
        // into text, which is never over a ceiling. Number.isFinite does
        // not convert, so only a real number passes.
        if (!Number.isFinite(amount) || amount < 0) return true;
        if (type.startsWith("prompt")) prompt += amount;
        else completion += amount;
    }
    return (
        prompt > MAX_PROXY_PROMPT_TOKENS ||
        completion > MAX_PROXY_COMPLETION_TOKENS
    );
}

const ZeroUsageCounts = CompletionUsageSchema.pick({
    prompt_tokens: true,
    completion_tokens: true,
});
const FinishReason = z.enum([
    "stop",
    "length",
    "tool_calls",
    "function_call",
    "content_filter",
]);

// An empty answer is passed through and billed like any other. Note the
// provider's finish reason on its row, without the content, so empty answers
// stay traceable by cause.
function emptyAnswerNote(
    output: unknown,
    outcome?: ResponseTrackingData["chatOutcome"],
): ErrorData | undefined {
    const stream = output as
        | { streamEvents?: unknown[]; doneSeen?: boolean }
        | undefined;
    const events = (
        Array.isArray(stream?.streamEvents) ? stream.streamEvents : [output]
    ) as {
        error?: unknown;
        citations?: unknown[];
        search_results?: unknown[];
        choices?: (ChoiceFinish & {
            index?: number;
            message?: Record<string, unknown>;
            delta?: Record<string, unknown>;
        })[];
    }[];
    const finishes = new Map<number, ChoiceFinish>();
    let hasOutput = false;
    let hasTool = false;
    let complete = !stream?.streamEvents || stream.doneSeen === true;
    const indices = new Set<number>();
    for (const event of events) {
        if (event?.error) complete = false;
        if (
            outcome &&
            (event?.citations?.length || event?.search_results?.length)
        )
            outcome.chatHasOutput = true;
        const choices = Array.isArray(event?.choices) ? event.choices : [];
        for (const choice of choices) {
            const message = choice?.message ?? choice?.delta;
            if (hasChatOutput(message)) {
                if (!outcome) return undefined;
                hasOutput = true;
                hasTool ||= Boolean(
                    message?.function_call ||
                        (Array.isArray(message?.tool_calls) &&
                            message.tool_calls.length),
                );
            }
            if (outcome) indices.add(choice?.index ?? 0);
            if (choice?.finish_reason == null) continue;
            const index = choice.index ?? 0;
            finishes.set(index, {
                finish_reason: choice.finish_reason,
                // A repeated finish chunk may omit the native reason.
                native_finish_reason:
                    choice.native_finish_reason ??
                    (finishes.get(index)?.finish_reason === choice.finish_reason
                        ? finishes.get(index)?.native_finish_reason
                        : undefined),
            });
        }
    }
    const ended = [...finishes.values()];
    if (outcome) {
        outcome.chatHasOutput ||= hasOutput;
        outcome.chatHasToolCall = hasTool;
        const finish = FinishReason.safeParse(ended[0]?.finish_reason);
        if (
            complete &&
            ended.length === indices.size &&
            finish.success &&
            ended.every((choice) => choice.finish_reason === finish.data)
        ) {
            outcome.chatFinishReason = finish.data;
        }
    }
    if (hasOutput) return undefined;
    if (
        !ended.length ||
        ended.some(({ finish_reason }) => finish_reason === "content_filter")
    ) {
        return undefined;
    }
    return {
        errorResponseCode: "empty_answer",
        errorMessage: emptyChatDiagnostic(ended),
    };
}

// A text answer reporting no tokens is billed at zero. Say why on its row,
// without the content, so the cause can be traced. Community agents report
// no usage by design.
function zeroUsageNote(
    provider: string | undefined,
    usage: Usage,
    output: unknown,
): ErrorData | undefined {
    if (provider === "community") return undefined;
    if (Object.values(usage).some((value) => Number(value) > 0)) {
        return undefined;
    }
    const stream = output as
        | { streamEvents?: unknown[]; doneSeen?: boolean }
        | undefined;
    const events = (stream?.streamEvents ?? [output]) as {
        usage?: unknown;
        choices?: {
            finish_reason?: unknown;
            message?: { content?: unknown };
            delta?: { content?: unknown };
        }[];
    }[];
    let contentChars = 0;
    let finishReason: unknown;
    let reportedUsage: unknown;
    for (const event of events) {
        for (const choice of event?.choices ?? []) {
            const content = choice.message?.content ?? choice.delta?.content;
            if (typeof content === "string") contentChars += content.length;
            finishReason = choice.finish_reason ?? finishReason;
        }
        reportedUsage = event?.usage ?? reportedUsage;
    }
    return {
        // A provider can answer a refused prompt with its own apology, uncharged.
        errorResponseCode:
            finishReason === "content_filter"
                ? CONTENT_POLICY_ERROR_CODE
                : "usage_zero",
        errorMessage: JSON.stringify({
            streamEvents: Array.isArray(stream?.streamEvents)
                ? stream.streamEvents.length
                : undefined,
            doneSeen:
                typeof stream?.doneSeen === "boolean"
                    ? stream.doneSeen
                    : undefined,
            finishReason: FinishReason.safeParse(finishReason).data,
            contentChars,
            usage: ZeroUsageCounts.safeParse(reportedUsage).data,
        }),
    };
}

function streamErrorClass(code: string | undefined): string {
    if (code === "usage_missing" || code === "usage_invalid") {
        return "UpstreamUsageError";
    }
    if (code === "upstream_stream_error") return "UpstreamStreamError";
    return "UpstreamFinishReasonError";
}

type StreamError = { status: number; code?: string };

// Every text protocol carries its terminal error in one of three places:
// Chat `{error}`, Responses `{type:"error", ...}` or
// `{type:"response.failed", response:{error}}`. OpenRouter's Responses skin
// puts its typed `error_type` beside `error`, so carry it along.
function streamErrorObject(event: object): object | undefined {
    const { error, type, response, error_type } = event as {
        error?: unknown;
        type?: unknown;
        error_type?: unknown;
        response?: { error?: unknown; error_type?: unknown };
    };
    const found = error ?? (type === "error" ? event : response?.error);
    if (!found || typeof found !== "object") return undefined;
    const errorType = error ? error_type : response?.error_type;
    return errorType === undefined
        ? found
        : { ...found, error_type: errorType };
}

// Provider-supplied error codes and messages can echo the request. Keep
// gateway classifications and known stream codes only.
function streamError(raw: unknown): StreamError {
    const { code, status: agentStatus } = (raw ?? {}) as {
        code?: unknown;
        status?: unknown;
    };
    if (
        code === "agent_error" &&
        (agentStatus === 400 || agentStatus === 402 || agentStatus === 429)
    ) {
        return { status: agentStatus, code };
    }
    const classification = classifyTextApiError(raw ?? {}, 502);
    const { status } = classification;
    if ("errorCode" in classification && status !== CONTENT_POLICY_STATUS) {
        return { status, code: classification.errorCode };
    }
    if (
        code === "usage_missing" ||
        code === "invalid_output_item" ||
        code === "upstream_stream_error" ||
        code === "upstream_error" ||
        code === "agent_error" ||
        code === "unsupported_parameter"
    ) {
        return { status, code };
    }
    if (status === CONTENT_POLICY_STATUS) return { status };
    return { status, code: responseErrorCode(raw) };
}

function finishReasonError(
    output: unknown,
    hasUsage: boolean,
): StreamError | undefined {
    if (!output || typeof output !== "object") return undefined;
    const streamEvents = (output as { streamEvents?: unknown }).streamEvents;
    const events = Array.isArray(streamEvents) ? streamEvents : [output];
    for (const event of events) {
        if (!event || typeof event !== "object") continue;
        const error = streamErrorObject(event);
        if (error || isResponsesFailure(event)) return streamError(error);
        const choices = (event as { choices?: unknown }).choices;
        if (!Array.isArray(choices)) continue;
        for (const choice of choices) {
            if (!choice || typeof choice !== "object") continue;
            const finish = choice as {
                finish_reason?: unknown;
                error?: unknown;
            };
            // Filtered completions with valid usage remain billable. Without
            // usage, preserve the rejection rather than report missing usage.
            if (!hasUsage && finish.finish_reason === "content_filter") {
                return { status: CONTENT_POLICY_STATUS };
            }
            if (finish.finish_reason === "error" || finish.error) {
                return streamError(finish.error);
            }
        }
    }
    return undefined;
}

// The fallback loop reports the served candidate as "config.targets[N]" via
// x-fallback-target. A fallback fired whenever N is not the primary index 0.
/** A failed provider call keeps its response headers on the error. */
function errorUpstreamRequestId(error: unknown): string | undefined {
    return upstreamRequestId(
        (error as { upstreamHeaders?: UpstreamHeaders } | undefined)
            ?.upstreamHeaders,
    );
}

function parseFallbackUsed(response: Response): boolean {
    const target = response.headers.get(FALLBACK_TARGET_HEADER);
    if (!target) return false;
    const match = target.match(/\[(\d+)\]/);
    return match ? Number(match[1]) > 0 : false;
}

// Resolve the per-event content-type expectation for billing. Returns null
// when the event type (or stream mode) has no content-type guard, so the
// caller skips the check entirely. Preserves the per-branch rules: image/video
// uses startsWith; text-stream only guards when a stream was requested and uses
// includes; audio allows audio/*, STT JSON, or explicitly marked timestamped
// TTS JSON. STT also supports plain-text subtitle and transcript formats.
function getContentTypeGuard(
    eventType: EventType,
    requestTracking: RequestTrackingData,
    response: Response,
): { kind: string; isExpected: (contentType: string) => boolean } | null {
    if (eventType === "generate.image") {
        return {
            kind: "image",
            isExpected: (contentType) =>
                contentType.startsWith("image/") ||
                contentType.startsWith("video/") ||
                // 3D models (model/gltf-binary, model/ply, ...) share this
                // EventType with image/video.
                contentType.startsWith("model/"),
        };
    }
    if (eventType === "generate.text" && requestTracking.streamRequested) {
        return {
            kind: "text-stream",
            isExpected: (contentType) =>
                contentType.includes("text/event-stream"),
        };
    }
    if (eventType === "generate.audio") {
        const isSTTModel =
            requestTracking.modelDefinition.outputModalities?.[0] === "text";
        const isTimestampedTts =
            response.headers.get("x-pollinations-response-format") ===
            "audio-with-timestamps";
        const isStemSeparation =
            requestTracking.modelDefinition.supportedEndpoints?.includes(
                "/alpha/audio/stem-separation",
            );
        return {
            kind: "audio",
            isExpected: (contentType) =>
                contentType.startsWith("audio/") ||
                (isStemSeparation &&
                    contentType.startsWith("application/zip")) ||
                (isSTTModel &&
                    (contentType.startsWith("application/json") ||
                        contentType.startsWith("text/plain"))) ||
                (isTimestampedTts &&
                    contentType.startsWith("application/json")),
        };
    }
    return null;
}

const STREAM_DONE = Symbol("stream-done");
const STREAM_RESET = Symbol("stream-reset");

async function* extractResponseStream(
    response: Response,
    deadline?: AbortSignal,
): AsyncGenerator<unknown> {
    if (!response.body) return;

    const textDecoder = new TextDecoderStream();
    // The parser only dispatches on a blank line; some providers close after
    // a single newline, so terminate the last event ourselves.
    const closeLastEvent = new TransformStream<string, string>({
        flush: (controller) => controller.enqueue("\n\n"),
    });
    const sseParser = new EventSourceParserStream();
    const eventStream = response.body
        .pipeThrough(textDecoder)
        .pipeThrough(closeLastEvent)
        .pipeThrough(sseParser);

    for await (const event of asyncIteratorStream(eventStream, deadline)) {
        if (event === STREAM_RESET) {
            yield STREAM_RESET;
            return;
        }
        if (event.data.trim() === "[DONE]") {
            yield STREAM_DONE;
            return;
        }

        let data: unknown;
        try {
            data = JSON.parse(event.data);
        } catch {
            continue;
        }
        yield normalizeResponsesTerminalEvent(data, event.event);
    }
}

/** Ends with STREAM_RESET when the provider's connection fails mid-stream. */
async function* asyncIteratorStream<T>(
    stream: ReadableStream<T>,
    deadline?: AbortSignal,
): AsyncGenerator<T | typeof STREAM_RESET> {
    const reader = stream.getReader();
    const stop = () => void reader.cancel().catch(() => {});
    if (deadline?.aborted) stop();
    else deadline?.addEventListener("abort", stop);
    try {
        while (true) {
            let result: ReadableStreamReadResult<T>;
            try {
                result = await reader.read();
            } catch {
                yield STREAM_RESET;
                return;
            }
            if (result.done) return;
            yield result.value;
        }
    } finally {
        deadline?.removeEventListener("abort", stop);
        // Stops the tracking branch if the loop ended before the stream did.
        stop();
        reader.releaseLock();
    }
}

/**
 * Who made the request, in the shape the event carries it.
 *
 * Every path that emits a generation row builds this the same way, so a new
 * identity column is added here once rather than in each emitter. Realtime
 * settles from a socket rather than a response and so keeps its own event
 * builder; it spreads this verbatim.
 */
export type UserData = {
    userId?: string;
    userTier?: string;
    parentRequestId?: string;
    apiKeyId?: string;
    apiKeyType?: ApiKeyType;
    apiKeyName?: string;
    apiKeyCreatedVia?: string;
    apiKeyCreatedForApp?: string;
    apiKeyCreatedForUserId?: string;
    apiKeyClientId?: string;
    apiKeyCreatedById?: string;
    apiKeyOriginAppId?: string;
};

export function requestIdentity(auth: AuthVariables["auth"]): UserData {
    const apiKeyMetadata = auth.apiKey?.metadata as
        | Record<string, unknown>
        | undefined;
    const byopClientKeyId = auth.apiKey?.byopClientKeyId;
    return {
        userId: auth.user?.id,
        userTier: auth.user?.tier,
        // A verified claim, never a header — the run token is the only channel
        // that crosses the hop.
        parentRequestId: auth.agentRun?.parentRequestId,
        apiKeyId: auth.apiKey?.id,
        apiKeyType: apiKeyMetadata?.keyType as ApiKeyType,
        apiKeyName: auth.apiKey?.name,
        // A BYOP key is created by the redirect flow, whatever its metadata
        // says it was created via.
        apiKeyCreatedVia: byopClientKeyId
            ? "redirect-auth"
            : (apiKeyMetadata?.createdVia as string | undefined),
        apiKeyClientId: byopClientKeyId ?? undefined,
        apiKeyCreatedById: apiKeyMetadata?.createdByApiKeyId as
            | string
            | undefined,
        apiKeyOriginAppId: apiKeyMetadata?.originAppKeyId as string | undefined,
        apiKeyCreatedForApp: auth.apiKey?.byopClientName ?? undefined,
        apiKeyCreatedForUserId: auth.apiKey?.byopClientUserId ?? undefined,
    };
}

type BalanceData = {
    selectedMeterId?: string;
    selectedMeterSlug?: string;
    balances: Record<string, number>;
};

type TrackingEventInput = {
    id: string;
    requestId: string;
    requestPath: string;
    startTime: Date;
    endTime: Date;
    attemptStartTime?: Date;
    environment: string;
    eventType: EventType;
    ipSubnet?: string;
    ipHash?: string;
    cacheKey?: string;
    userTracking: UserData;
    balanceTracking: BalanceData;
    requestTracking: RequestTrackingData;
    responseTracking: ResponseTrackingData;
    markup: MarkupResolution | null;
    communityModelReward: CommunityModelRewardResolution | null;
    billedPrice: number;
    errorTracking?: ErrorData;
    privateModel: boolean;
    privateRoute: boolean;
};

// Reduce the per-rule adjustment breakdown into the two Map columns the event
// carries (keyed by versioned rule id). Returns undefined for both fields when
// there are no adjustments so removeUnset drops them and ClickHouse's
// DEFAULT map() fills them — a literal {} would serialize on every event.
export function reduceAdjustmentsToEventFields(
    adjustments: BillingAdjustment[] | undefined,
): {
    adjustmentCosts?: Record<string, number>;
    adjustmentUnits?: Record<string, number>;
} {
    if (!adjustments || adjustments.length === 0) return {};
    const adjustmentCosts: Record<string, number> = {};
    const adjustmentUnits: Record<string, number> = {};
    for (const { ruleId, cost, units } of adjustments) {
        // Defensive: sum on the off chance the same rule id appears twice.
        adjustmentCosts[ruleId] = (adjustmentCosts[ruleId] ?? 0) + cost;
        adjustmentUnits[ruleId] = (adjustmentUnits[ruleId] ?? 0) + units;
    }
    return { adjustmentCosts, adjustmentUnits };
}

function createTrackingEvent({
    id,
    requestId,
    requestPath,
    startTime,
    endTime,
    attemptStartTime,
    environment,
    eventType,
    ipSubnet,
    ipHash,
    cacheKey,
    userTracking,
    balanceTracking,
    requestTracking,
    responseTracking,
    markup,
    communityModelReward,
    billedPrice,
    errorTracking,
    privateModel,
    privateRoute,
}: TrackingEventInput): InsertGenerationEvent {
    return {
        id,
        requestId,
        requestPath,
        startTime,
        endTime,
        responseTime: endTime.getTime() - startTime.getTime(),
        attemptResponseTime: attemptStartTime
            ? endTime.getTime() - attemptStartTime.getTime()
            : undefined,
        responseStatus: responseTracking.responseStatus,
        environment,
        eventType,
        ipSubnet,
        ipHash,

        ...(cacheKey && {
            cacheHit: responseTracking.cacheHit,
            cacheType: responseTracking.cacheHit ? "EXACT" : "MISS",
            cacheKey,
        }),

        ...userTracking,

        modelRequested: requestTracking.modelRequested,
        resolvedModelRequested: requestTracking.resolvedModelRequested,
        modelUsed: responseTracking.modelUsed,
        communityEndpointType: requestTracking.communityEndpointType,
        privateModel,
        privateRoute,
        modelProviderUsed:
            responseTracking.modelProviderUsed ?? requestTracking.modelProvider,
        upstreamRequestId: responseTracking.upstreamRequestId,
        costVariant: responseTracking.costVariant,
        fallbackUsed: responseTracking.fallbackUsed,
        isFinal: responseTracking.isFinal ?? true,

        isBilledUsage: responseTracking.isBilledUsage,

        ...balanceTracking,
        ...reduceAdjustmentsToEventFields(responseTracking.adjustments),

        // Billed rows record the effective sheet resolved at billing time
        // (cost variant merged); not-billed rows fall back to the base sheet.
        ...priceToEventParams(
            responseTracking.priceDefinition ??
                requestTracking.modelPriceDefinition,
        ),
        ...usageToEventParams(responseTracking.usage),
        ...(responseTracking.chatOutcome && requestTracking.chatOptions),
        ...responseTracking.chatOutcome,

        totalCost: responseTracking.cost?.totalCost || 0,
        totalPrice: billedPrice,
        devPrice: responseTracking.price?.totalPrice || 0,
        markupRate: markup?.markupRate ?? 0,
        communityModelRewardUserId: communityModelReward?.userId,
        communityModelRewardRate: communityModelReward?.rewardRate ?? 0,
        communityModelRewardAmount: communityModelReward?.credit ?? 0,

        ...responseTracking.contentFilterResults,
        ...errorTracking,
    };
}

/** Pricing inputs the caller states in the validated request body. */
function requestedPricingInput(request: HonoRequest): PricingInput | undefined {
    const body = request.valid("json" as never) as
        | { web_search_options?: { search_context_size?: unknown } }
        | undefined;
    const size = body?.web_search_options?.search_context_size;
    return size === "low" || size === "medium" || size === "high"
        ? { searchContextSize: size }
        : undefined;
}

async function extractStreamRequested(request: HonoRequest): Promise<boolean> {
    if (request.method === "GET") {
        // "stream" is a query param, not a route param.
        return parseBooleanLike(request.query("stream")) ?? false;
    }
    if (request.method === "POST") {
        const contentType = request.header("content-type") || "";
        // Skip JSON parsing for multipart requests (e.g., audio transcription)
        if (contentType.includes("multipart/form-data")) {
            return false;
        }
        try {
            const stream = (
                request.valid("json" as never) as
                    | { stream?: unknown }
                    | undefined
            )?.stream;
            if (stream !== undefined) {
                return parseBooleanLike(stream) ?? false;
            }
        } catch {
            // Fall back to parsing a cloned raw body for routes without JSON validation.
        }
        try {
            const stream = (
                (await request.raw.clone().json()) as { stream?: unknown }
            ).stream;
            return parseBooleanLike(stream) ?? false;
        } catch {
            return false;
        }
    }
    return false;
}

function extractUsageHeaders(response: Response): ModelUsage | null {
    if (response.headers.get(USAGE_MISSING_HEADER) === "true") {
        return null;
    }
    const modelUsed = response.headers.get("x-model-used");
    if (!modelUsed) {
        throw new Error(
            "Failed to determine model: x-model-used header was missing",
        );
    }
    const unitsHeader = response.headers.get(PROVIDER_BILLING_HEADERS.units);
    const unitCostHeader = response.headers.get(
        PROVIDER_BILLING_HEADERS.unitCost,
    );
    let providerBilling: PricingInput["providerBilling"];
    if (unitsHeader !== null || unitCostHeader !== null) {
        const units = Number(unitsHeader);
        const unitCost = Number(unitCostHeader);
        // Zero units is a real receipt: a free run the provider charged
        // nothing for. Dropping it leaves the model with failures only.
        // A missing or blank header also converts to 0, so reject it first.
        if (
            !unitsHeader?.trim() ||
            !Number.isFinite(units) ||
            units < 0 ||
            !Number.isFinite(unitCost) ||
            unitCost <= 0
        ) {
            throw new Error("Invalid provider billing receipt");
        }
        providerBilling = { units, unitCost };
    }
    const usage = parseUsageHeaders(response.headers);
    return {
        model: modelUsed,
        usage,
        pricingInput: {
            providerBilling,
            hasExplicitCacheHit:
                response.headers.get(PROMPT_CACHE_TYPE_HEADER) === "ephemeral",
        },
    };
}

/** Reads tracking's own copy, which responseForTracking left empty when unused. */
async function extractResponseJsonOutput(
    response: Response,
): Promise<unknown | undefined> {
    const contentType = response.headers.get("content-type") || "";
    if (!response.body || !contentType.includes("application/json"))
        return undefined;
    try {
        return await response.json();
    } catch {
        return undefined;
    }
}

function extractContentFilterHeaders(
    response: Response,
): GenerationEventContentFilterParams {
    const parseResult = ContentFilterResultHeadersSchema.safeParse(
        Object.fromEntries(response.headers.entries()),
    );
    return parseResult.data || {};
}

async function extractUsageAndContentFilterResultsHeaders(
    response: Response,
): Promise<{
    modelUsage: ModelUsage | null;
    output?: unknown;
    contentFilterResults: GenerationEventContentFilterParams;
}> {
    const modelUsage = extractUsageHeaders(response);
    const output = await extractResponseJsonOutput(response);
    if (modelUsage) {
        modelUsage.output = output;
    }
    return {
        modelUsage,
        output,
        contentFilterResults: extractContentFilterHeaders(response),
    };
}

async function extractUsageAndContentFilterResultsStream(
    response: Response,
    protocol: StreamProtocol,
    deadline?: AbortSignal,
): Promise<{
    modelUsage: ModelUsage | null;
    output?: unknown;
    contentFilterResults: GenerationEventContentFilterParams;
    upstreamReset?: boolean;
}> {
    const log = getLogger(["hono", "track", "stream"]);
    const EventSchema = z.object({
        // Usage-only terminal chunks need not repeat model or choice metadata.
        model: z.string().optional(),
        // Preserve Perplexity's provider-reported request cost for billing
        // rules that inspect the original event.
        usage: CompletionUsageSchema.extend({
            cost: z.unknown().nullish(),
        }).nullish(),
        choices: z
            .array(
                z.object({
                    content_filter_results: ContentFilterResultSchema.nullish(),
                }),
            )
            .default([]),
        prompt_filter_results: z
            .array(
                z.object({
                    content_filter_results: ContentFilterResultSchema,
                }),
            )
            .nullish(),
    });

    let model: string | undefined;
    let usage: Usage | undefined;
    let hasExplicitCacheHit = false;
    let promptFilterResults: ContentFilterResult = {};
    let completionFilterResults: ContentFilterResult = {};
    // Every chunk is kept: billing rules scan them all (Gemini grounding
    // metadata can sit on any chunk); only the error log is trimmed.
    const streamEvents: unknown[] = [];
    // What billing reads: the stream up to its first terminal. Failure
    // detection still reads every event.
    let billingOutput: unknown;
    let doneSeen = false;
    let upstreamReset = false;

    for await (const event of extractResponseStream(response, deadline)) {
        if (event === STREAM_DONE) {
            if (protocol === "chat") doneSeen = true;
            continue;
        }
        // What arrived before a reset still counts, but only a terminal
        // makes it billable.
        if (event === STREAM_RESET) {
            upstreamReset = true;
            continue;
        }
        const parseResult = EventSchema.safeParse(event);
        // Optional choice/filter metadata must not invalidate genuine usage.
        const chunk = event as {
            usage?: unknown;
            error?: unknown;
            unbilledUsage?: unknown;
        } | null;
        const usageResult = EventSchema.shape.usage.safeParse(
            chunk?.usage ??
                (chunk?.error && typeof chunk.error === "object"
                    ? chunk.unbilledUsage
                    : undefined),
        );
        if (doneSeen) {
            billingOutput ??= { streamEvents: streamEvents.slice(), doneSeen };
        }
        streamEvents.push(event);

        const incomingPromptFilterResults =
            parseResult.data?.prompt_filter_results?.map(
                (entry) => entry.content_filter_results,
            ) || [];

        promptFilterResults = mergeContentFilterResults([
            ...incomingPromptFilterResults,
            promptFilterResults,
        ]);

        const incomingCompletionFilterResults =
            parseResult.data?.choices[0]?.content_filter_results;

        completionFilterResults = mergeContentFilterResults([
            incomingCompletionFilterResults || {},
            completionFilterResults,
        ]);

        if (protocol === "chat" && usageResult.data) {
            if (usage) {
                log.warn("Multiple usage objects found in event stream");
            }
            usage = openaiUsageToUsage(usageResult.data);
            hasExplicitCacheHit = hasExplicitPromptCacheHit(usageResult.data);
            const eventModel = (event as { model?: unknown } | null)?.model;
            if (typeof eventModel === "string") model = eventModel;
        }

        // A Responses stream ends with its usage event, not [DONE]. The first
        // terminal sets the usage; a later one cannot change it, though a
        // later failure still stops billing.
        const responsesUsage =
            protocol === "responses" &&
            !doneSeen &&
            getResponsesEventUsage(event);
        if (responsesUsage) {
            usage = responsesUsage.usage;
            hasExplicitCacheHit = responsesUsage.hasExplicitCacheHit;
            model = responsesUsage.model ?? model;
            doneSeen = true;
        }
    }

    const contentFilterResults = contentFilterResultsToEventParams({
        promptFilterResults,
        completionFilterResults,
    });

    // Our id wins over the name the provider puts in its chunks: for a
    // community endpoint that name is its upstream's, and after a rescue it
    // belongs to a different owner's model than the one that served.
    const servedModel = response.headers.get(MODEL_USED_HEADER) || model;
    const output =
        streamEvents.length > 0 ? { streamEvents, doneSeen } : undefined;
    if ((deadline?.aborted || upstreamReset) && !doneSeen) {
        return {
            modelUsage: null,
            output,
            contentFilterResults,
            upstreamReset,
        };
    }
    if (!servedModel || !usage) {
        log.error("No usage object found in event stream");
        return { modelUsage: null, output, contentFilterResults };
    }

    return {
        modelUsage: {
            model: servedModel,
            usage,
            output: billingOutput ?? output,
            pricingInput: { hasExplicitCacheHit },
        },
        output,
        contentFilterResults,
    };
}

async function extractUsageAndContentFilterResults(
    eventType: EventType,
    requestTracking: RequestTrackingData,
    response: Response,
): Promise<{
    modelUsage: ModelUsage | null;
    output?: unknown;
    contentFilterResults: GenerationEventContentFilterParams;
    upstreamReset?: boolean;
}> {
    const contentType = response.headers.get("content-type") || "";
    if (
        eventType === "generate.text" &&
        requestTracking.streamRequested &&
        response.body instanceof ReadableStream &&
        contentType.includes("text/event-stream")
    ) {
        return await extractUsageAndContentFilterResultsStream(
            response,
            requestTracking.streamProtocol ?? "chat",
            requestTracking.disconnect?.deadline,
        );
    }
    return await extractUsageAndContentFilterResultsHeaders(response);
}

// Boolean moderation flags arrive as header strings ("true"/"false" via
// String(value) in contentFilterResultsToHeaders), so parse them back here.
const HeaderBooleanSchema = z
    .enum(["true", "false"])
    .transform((value) => value === "true");

// biome-ignore format: custom formatting
const ContentFilterResultHeadersSchema = z
    .object({
        "x-moderation-prompt-hate-severity": 
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-prompt-self-harm-severity": 
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-prompt-sexual-severity": 
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-prompt-violence-severity": 
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-prompt-jailbreak-detected": 
            HeaderBooleanSchema.optional().catch(undefined),
        "x-moderation-completion-hate-severity": 
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-completion-self-harm-severity":
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-completion-sexual-severity": 
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-completion-violence-severity":
            ContentFilterSeveritySchema.optional().catch(undefined),
        "x-moderation-completion-protected-material-text-detected": 
            HeaderBooleanSchema.optional().catch(undefined),
        "x-moderation-completion-protected-material-code-detected": 
            HeaderBooleanSchema.optional().catch(undefined),
    })
    .transform((headers) => removeUnset({
        moderationPromptHateSeverity:
            headers["x-moderation-prompt-hate-severity"],
        moderationPromptSelfHarmSeverity:
            headers["x-moderation-prompt-self-harm-severity"],
        moderationPromptSexualSeverity:
            headers["x-moderation-prompt-sexual-severity"],
        moderationPromptViolenceSeverity:
            headers["x-moderation-prompt-violence-severity"],
        moderationPromptJailbreakDetected:
            headers["x-moderation-prompt-jailbreak-detected"],
        moderationCompletionHateSeverity:
            headers["x-moderation-completion-hate-severity"],
        moderationCompletionSelfHarmSeverity:
            headers["x-moderation-completion-self-harm-severity"],
        moderationCompletionSexualSeverity:
            headers["x-moderation-completion-sexual-severity"],
        moderationCompletionViolenceSeverity:
            headers["x-moderation-completion-violence-severity"],
        moderationCompletionProtectedMaterialTextDetected:
            headers["x-moderation-completion-protected-material-text-detected"],
        moderationCompletionProtectedMaterialCodeDetected:
            headers["x-moderation-completion-protected-material-code-detected"],
    }));

type ErrorData = {
    upstreamStatus?: number;
    errorResponseCode?: string;
    errorSource?: string;
    errorMessage?: string;
    // errorStack and errorDetails removed to reduce D1 memory usage
};

/**
 * Why the generation coordinator failed, as a fixed label: the RPC error's own
 * text can hold request content, so it is never recorded.
 */
function coordinationFailure(error?: Error): string | undefined {
    if (error?.message !== "Generation coordination is unavailable") return;
    const cause = error.cause as
        | { overloaded?: boolean; durableObjectReset?: boolean }
        | undefined;
    if (cause?.overloaded) return "overloaded";
    if (cause?.durableObjectReset) return "reset";
    return cause instanceof Error &&
        /^network connection lost/i.test(cause.message)
        ? "connection lost"
        : "other";
}

export function collectErrorData(
    status: number,
    error?: Error,
    communityModel = false,
): ErrorData {
    if (status < 400 && !error) return {};
    let source: string | undefined;
    let explicitCode: string | undefined;
    if (error instanceof UpstreamError) {
        explicitCode = error.errorCode;
        if (!(error instanceof UserImageError)) {
            source = error.requestUrl?.hostname;
            const code = cloudflare530Code(error);
            if (code) explicitCode ??= `CLOUDFLARE_${code}`;
        }
    }
    // My Models shows a community model's source to its owner as a hostname.
    if (!communityModel) source ??= coordinationFailure(error);
    if (error instanceof PaymentRequiredError) explicitCode = error.errorCode;
    // Failed fallback attempts can carry the status on a plain service error.
    const upstreamStatus =
        error instanceof UserImageError
            ? undefined
            : (error as { upstreamStatus?: number } | undefined)
                  ?.upstreamStatus;
    const category = error ? errorCategory(error) : "other";
    return {
        upstreamStatus,
        // Prefer the error's explicit code (e.g. content_policy_violation) so
        // analytics can distinguish it from a generic status-derived code.
        errorResponseCode: explicitCode ?? getErrorCode(status),
        errorSource: source,
        errorMessage:
            category === "other" ? getDefaultErrorMessage(status) : category,
    };
}

/**
 * The status the request would have returned had this failed attempt been the
 * last one, so an attempt row reads like any other error row on the dashboards:
 * upstream 4xx that are our own concern (auth, quota) arrive as 502 on the
 * served path too, and counting them as client errors would hide a model whose
 * every request is rate limited.
 */
function failedAttemptStatus(error: unknown): number {
    const failure = error as
        | { status?: unknown; upstreamStatus?: unknown }
        | null
        | undefined;
    const status = failure && upstreamStatus(failure);
    return typeof status === "number" ? remapUpstreamStatus(status) : 500;
}
