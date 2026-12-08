import { getLogger } from "@logtape/logtape";
import type { ApiKeyType } from "@shared/auth/api-key-creation.ts";
import {
    AUTO_TOP_UP_THRESHOLD_POLLEN,
    LOW_BALANCE_SHARE,
} from "@shared/billing/auto-top-up.ts";
import { payerBucketToMeter } from "@shared/billing/balance.ts";
import { mayOverdraw } from "@shared/billing/internal-automation.ts";
import {
    type CommunityModelRewardResolution,
    handleBalanceDeduction,
    type MarkupResolution,
    selectCommunityModelReward,
} from "@shared/billing/track-helpers.ts";
import {
    getRealClientIp,
    hashIp,
    stripIPv4MappedPrefix,
    truncateIpToSubnet,
} from "@shared/client-ip.ts";
import { user as userTable } from "@shared/db/better-auth.ts";
import type { ErrorVariables } from "@shared/error.ts";
import {
    getDefaultErrorMessage,
    getErrorCode,
    remapUpstreamStatus,
    UpstreamError,
} from "@shared/error.ts";
import {
    getTinybirdDatasourceIngestUrl,
    sendErrorEventToTinybird,
    sendToTinybird,
} from "@shared/events.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import { roundPollenLedgerAmount } from "@shared/billing/precision.ts";
import {
    collectRequestInputs,
    stringifyRequestInputs,
} from "@shared/observability/request-inputs.ts";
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
    MAX_COMMUNITY_COMPLETION_TOKENS,
    MAX_COMMUNITY_PROMPT_TOKENS,
} from "@shared/community-endpoints.ts";
import { classifyTextApiError } from "@/text/errors.ts";
import {
    getResponsesEventUsage,
    isResponsesFailure,
    normalizeResponsesTerminalEvent,
} from "@/text/responses/tracking.ts";
import { summarizeStreamForLog } from "@/text/streamSummary.ts";
import { generateRandomId, parseBooleanLike } from "@/util.ts";
import {
    releaseApiKeyBudgetReservation,
    requiresPaidBalance,
} from "@/utils/generation-access.ts";
import {
    type FallbackAttempt,
    type FallbackCandidate,
    fallbackCandidates,
} from "../fallback.ts";
import { releaseRequestHold } from "../utils/wallet-hold.ts";

export type ModelUsage = {
    model: string;
    usage: Usage;
    output?: unknown;
    pricingInput?: PricingInput;
};

type RequestTrackingData = {
    modelRequested: string | null;
    resolvedModelRequested: string;
    modelProvider?: string;
    communityEndpointType?: InsertGenerationEvent["communityEndpointType"];
    modelDefinition: ModelDefinition;
    modelCostDefinition: CostDefinition;
    modelPriceDefinition: PriceDefinition;
    streamRequested: boolean;
    referrerData: ReferrerData;
};

type ResponseTrackingData = {
    responseStatus: number;
    cacheHit: boolean;
    isBilledUsage: boolean;
    fallbackUsed: boolean;
    /** False only on a call that was moved on from; the outcome row leaves it true. */
    isFinal?: boolean;
    modelUsed?: string;
    modelProviderUsed?: string;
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
    // Parsed response/SSE output retained for the private 24-hour error log.
    errorOutput?: unknown;
};

export type TrackVariables = {
    track: {
        modelRequested: string | null;
        resolvedModelRequested: string;
        streamRequested: boolean;
        detachedExecutionTracked?: boolean;
        overrideResponseTracking: (response: Response) => void;
        // Service layers register normalized request facts that affect
        // pricing. Consumed once at billing time by selectCostVariant.
        setPricingInput: (input: PricingInput) => void;
        /** Ordered upstream calls; one is marked when it settles the request. */
        attempts: FallbackAttempt[];
    };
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
            // Owner-only models stay out of public stats. A private model asked
            // for drops the row; a private fallback that served a public model
            // keeps the row in that model's totals, with its route unnamed.
            const isPrivate = (id: string | undefined) =>
                fallbackCandidates(modelInfo).some(
                    (candidate) =>
                        candidate.communityEndpoint?.visibility === "private" &&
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
            overrideResponseTracking: (response: Response) => {
                responseOverride = response;
            },
            setPricingInput: (input: PricingInput) => {
                pricingInput = { ...pricingInput, ...input };
            },
            attempts,
        });

        await next();

        // Detached execution already tracked the provider failure. The outer
        // caller only receives that captured result and must not emit it again.
        if (c.var.track.detachedExecutionTracked) return;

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
                // Catalog routes retain their listing's quote. A caller-listed
                // alternate is charged at its own price and balance rules.
                // Emitted only after the response above is captured: any
                // await before that clone lets the body start streaming, and
                // cloning a locked stream throws.
                // One row per call that was moved on from. The failure that
                // ended the request is not among them: it is the response, and
                // the settlement row below carries it — under the name only the
                // loop can supply. So a request emits one row per upstream call.
                //
                // A rescued attempt can still have been paid: the handler
                // reports the provider's charge on the error (the same
                // billedUsage the request-ending failure settles), so the
                // attempt row settles it too instead of emitting a free row —
                // the direct path collects this charge, and a rescued request
                // must not waive it. The billings are computed here and the
                // rows emitted after the wallet deduction below, so each
                // billed row can carry its share of the charged pollen.
                const movedOnAttempts: Array<{
                    attempt: FallbackAttempt;
                    status: ReturnType<typeof failedAttemptStatus>;
                    billedUsage: Usage | undefined;
                    billing: ReturnType<typeof calculateUsageBilling> | undefined;
                    errorUsage: ReturnType<typeof trackJsonErrorUsage>;
                }> = [];
                let attemptsBilledTotalPrice = 0;
                for (const attempt of attempts) {
                    if (attempt.settled) continue;
                    const billedUsage =
                        attempt.error instanceof UpstreamError
                            ? attempt.error.billedUsage
                            : undefined;
                    const billing =
                        billedUsage &&
                        !isImplausibleProxyUsage(
                            eventType,
                            attempt.candidate,
                            billedUsage,
                        )
                            ? calculateUsageBilling({
                                  model: requestTracking.resolvedModelRequested,
                                  usage: billedUsage,
                                  servedBy:
                                      attempt.candidate.definition ??
                                      requestTracking.modelDefinition,
                                  quotedBy: quotedModel(
                                      requestTracking,
                                      attempt.candidate,
                                  ),
                                  input: pricingInput,
                              })
                            : undefined;
                    if (billing) {
                        attemptsBilledTotalPrice += billing.price.totalPrice;
                    }
                    movedOnAttempts.push({
                        attempt,
                        status: failedAttemptStatus(attempt.error),
                        billedUsage,
                        billing,
                        errorUsage: trackJsonErrorUsage(
                            eventType,
                            requestTracking,
                            attempt.candidate,
                            attempt.error,
                            pricingInput,
                        ),
                    });
                }
                const tracked = await trackResponse(
                    eventType,
                    requestTracking,
                    response,
                    finalCandidate,
                    pricingInput,
                    c.get("error"),
                );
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
                        : tracked;
                if (responseTracking.cacheHit) {
                    await releaseApiKeyBudgetReservation(c.var, c.env);
                    return;
                }
                // trackResponse consumes SSE text and JSON bodies, so for
                // those endTime marks actual response completion — not
                // time-to-first-byte. Binary bodies (image/audio) are never
                // read by tracking, so their endTime stays ~header arrival.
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
                let shouldRunAutoTopUp = false;
                billingStarted = true;
                try {
                    const requestedCommunityEndpoint =
                        billingModel.communityEndpoint;
                    const servedCommunityEndpoint =
                        finalCandidate.communityEndpoint;
                    const servedHold = c.var.walletHold;
                    const deduction = await handleBalanceDeduction({
                        db: balanceDb,
                        // One deduction for the whole request: the final
                        // settlement plus every rescued paid attempt the
                        // loop settled above.
                        isBilledUsage:
                            responseTracking.isBilledUsage ||
                            attemptsBilledTotalPrice > 0,
                        totalPrice:
                            (responseTracking.price?.totalPrice ?? 0) +
                            attemptsBilledTotalPrice,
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
                        apiKeyReservedAmount:
                            c.var.balance.apiKeyReservation?.amount,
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
                    c.var.balance.apiKeyReservation = undefined;
                    // A settled hold is gone, so it needs no release below.
                    if (servedHold && deduction.payerBucket)
                        c.set("walletHold", undefined);
                    markup = deduction.markup;
                    communityModelReward = deduction.communityModelReward;
                    payerBucket = deduction.payerBucket;
                    billedPrice = deduction.billedPrice;
                    const totalPrice =
                        (responseTracking.price?.totalPrice ?? 0) +
                        attemptsBilledTotalPrice;
                    const packBalance = deduction.postDeductionPackBalance;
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
                } catch (error) {
                    log.error(
                        "Billing deduction failed after response; continuing tracking: {error}",
                        {
                            error:
                                error instanceof Error
                                    ? error.message
                                    : String(error),
                        },
                    );
                }
                const committedBalanceTracking = payerBucket
                    ? {
                          ...balanceTracking(),
                          ...payerBucketToMeter(payerBucket),
                      }
                    : balanceTracking();

                // Emit the moved-on attempts now, after the wallet deduction:
                // a billed row carries its share of the deduction's charged
                // pollen (proportional to its sheet price), so the request's
                // rows add up to what was actually deducted.
                const chargedShareDenominator =
                    (responseTracking.price?.totalPrice ?? 0) +
                    attemptsBilledTotalPrice;
                let attemptChargedShares = 0;
                for (const row of movedOnAttempts) {
                    const chargedShare =
                        row.billing &&
                        billedPrice > 0 &&
                        chargedShareDenominator > 0 &&
                        row.billing.price.totalPrice > 0
                            ? roundPollenLedgerAmount(
                                  (billedPrice *
                                      row.billing.price.totalPrice) /
                                      chargedShareDenominator,
                              )
                            : 0;
                    attemptChargedShares += chargedShare;
                    await emitRow({
                        startTime: row.attempt.startedAt,
                        endTime: row.attempt.endedAt,
                        attemptStartTime: row.attempt.startedAt,
                        balanceTracking: balanceTracking(),
                        billedPrice: chargedShare,
                        responseTracking: {
                            ...(row.billing ? {} : row.errorUsage),
                            ...(row.billing ?? {}),
                            ...(row.billing
                                ? { usage: row.billedUsage }
                                : {}),
                            responseStatus: row.status,
                            cacheHit: false,
                            isBilledUsage: Boolean(row.billing),
                            isFinal: false,
                            fallbackUsed:
                                row.attempt.candidate.id !==
                                requestTracking.resolvedModelRequested,
                            modelUsed: row.attempt.candidate.id,
                            modelProviderUsed:
                                row.attempt.candidate.definition?.provider ??
                                requestTracking.modelProvider,
                        },
                        errorTracking: collectErrorData(
                            row.status,
                            row.attempt.error instanceof Error
                                ? row.attempt.error
                                : undefined,
                        ),
                    });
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
                    // The final row carries the remainder of the charged
                    // pollen after the billed attempt rows took their shares.
                    billedPrice: Math.max(
                        0,
                        roundPollenLedgerAmount(
                            billedPrice - attemptChargedShares,
                        ),
                    ),
                    errorTracking:
                        responseTracking.errorTracking ??
                        collectErrorData(response.status, c.get("error")),
                });

                if (
                    responseTracking.errorOutput !== undefined &&
                    responseTracking.responseStatus >= 500
                ) {
                    const errorTracking = responseTracking.errorTracking;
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
                            error_code: errorTracking?.errorResponseCode,
                            error_class: streamErrorClass(
                                errorTracking?.errorResponseCode,
                            ),
                            message: errorTracking?.errorMessage,
                            upstream_status: response.status,
                            upstream_body: stringifyErrorOutput(
                                responseTracking.errorOutput,
                            ),
                            edge_colo: (
                                c.req.raw as Request & {
                                    cf?: { colo?: string };
                                }
                            ).cf?.colo,
                            model_requested:
                                finalEvent.modelRequested ?? undefined,
                            resolved_model_requested:
                                finalEvent.resolvedModelRequested,
                            request_inputs: stringifyRequestInputs(
                                await collectRequestInputs(c),
                            ),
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
            })()
                .catch(async (error) => {
                    if (!billingStarted) {
                        await releaseApiKeyBudgetReservation(c.var, c.env);
                    }
                    throw error;
                })
                .finally(() => releaseRequestHold(c)),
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
    } catch (error) {
        log.warn("Auto top-up trigger errored for user {userId}: {error}", {
            userId,
            error: error instanceof Error ? error.message : String(error),
        });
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
    const referrerData = extractReferrerHeader(request);

    return {
        modelRequested,
        resolvedModelRequested,
        modelProvider,
        communityEndpointType: modelInfo.communityEndpoint?.type,
        modelDefinition,
        modelCostDefinition,
        modelPriceDefinition,
        streamRequested,
        referrerData,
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
    return new Response(override.body, {
        status: override.status,
        headers,
    });
}

/** Avoid cloning binary streams that tracking never reads. */
function responseForTracking(response: Response): Response {
    const contentType = response.headers.get("content-type") || "";
    const readsBody =
        contentType.includes("text/event-stream") ||
        contentType.includes("application/json");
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

function trackJsonErrorUsage(
    eventType: EventType,
    request: RequestTrackingData,
    candidate: FallbackCandidate,
    error: unknown,
    input?: PricingInput,
): Partial<ResponseTrackingData> {
    if (
        eventType !== "generate.text" ||
        !(error instanceof Error) ||
        !("responseBody" in error) ||
        typeof error.responseBody !== "string"
    ) {
        return {};
    }
    let output: { usage?: unknown };
    try {
        output = JSON.parse(error.responseBody);
    } catch {
        return {};
    }
    const parsed = CompletionUsageSchema.safeParse(output?.usage);
    if (!parsed.success) return {};
    const usage = openaiUsageToUsage(parsed.data);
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
                hasExplicitCacheHit: hasExplicitPromptCacheHit(parsed.data),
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
        // A failure is billed only when the provider charged for it, which the
        // handler reports on the error (an xAI video rejected after generation,
        // or a paid generation whose receipt survived the failure, or a
        // post-charge transcription metering/receipt failure).
        const usage =
            error instanceof UpstreamError ? error.billedUsage : undefined;
        const billedProviderBilling =
            error instanceof UpstreamError
                ? error.billedProviderBilling
                : undefined;
        const providerBilling =
            error instanceof UpstreamError ? error.providerBilling : undefined;
        const receipt = billedProviderBilling ?? providerBilling;
        if (
            (!usage && !receipt) ||
            (usage !== undefined &&
                isImplausibleProxyUsage(eventType, candidate, usage))
        ) {
            return notBilled({
                modelUsed,
                ...trackJsonErrorUsage(
                    eventType,
                    requestTracking,
                    candidate,
                    error,
                    pricingInput,
                ),
            });
        }
        // Provider receipts (e.g. Replicate GPU seconds, fal billable units)
        // settle units x unitCost through the same pricing-input override the
        // success path uses; token usage stays empty when only the receipt
        // proves the charge.
        const effectiveUsage = usage ?? {};
        const effectiveInput = receipt
            ? { ...pricingInput, providerBilling: receipt }
            : pricingInput;
        return {
            responseStatus: response.status,
            cacheHit,
            isBilledUsage: true,
            fallbackUsed,
            ...calculateUsageBilling({
                model: resolvedModelRequested,
                usage: effectiveUsage,
                servedBy:
                    candidate.definition ?? requestTracking.modelDefinition,
                quotedBy,
                input: effectiveInput,
            }),
            modelUsed,
            modelProviderUsed,
            usage: effectiveUsage,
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
            "Unexpected content-type for billing: {contentType} for model {model} (kind={kind})",
            {
                contentType,
                model: resolvedModelRequested,
                kind: contentTypeGuard.kind,
            },
        );
        return notBilled({ modelUsed });
    }

    const { modelUsage, output, contentFilterResults } =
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
                output,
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
                    finishError.message ??
                    (finishError.status === CONTENT_POLICY_STATUS
                        ? "Upstream rejected generation for content policy"
                        : "Upstream ended generation with finish_reason=error"),
            },
            errorOutput: output,
        };
    }
    if (!modelUsage) {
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
                errorTracking: {
                    errorResponseCode: "usage_missing",
                    errorMessage: `Provider omitted valid usage for model ${resolvedModelRequested}`,
                },
                errorOutput: output ?? { streamEvents: [] },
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
    if (isImplausibleProxyUsage(eventType, candidate, modelUsage.usage)) {
        return notBilled({
            responseStatus: 502,
            modelUsed,
            usage: {},
            contentFilterResults,
            errorTracking: {
                errorResponseCode: "usage_invalid",
                errorMessage: `Community provider reported implausible usage: ${JSON.stringify(modelUsage.usage)}`,
            },
            errorOutput: { usage: modelUsage.usage },
        });
    }
    // Provider cost follows the serving route; price follows its caller choice.
    const {
        cost,
        price,
        adjustments,
        servedPrice,
        priceDefinition,
        costVariant,
    } = calculateUsageBilling({
        model: resolvedModelRequested,
        usage: modelUsage.usage,
        servedBy: candidate.definition ?? requestTracking.modelDefinition,
        quotedBy,
        output: modelUsage.output,
        input: billingInput,
    });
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
        errorTracking:
            eventType === "generate.text"
                ? zeroUsageNote(
                      modelProviderUsed,
                      modelUsage.usage,
                      modelUsage.output,
                  )
                : undefined,
    };
}

// A community proxy reports its own usage and its owner earns from it, so a
// text call that claims more than this, summed over every prompt and every
// completion bucket, is never charged. The ceilings are shared with the
// request-side capability gates (fallbackCompatibility.ts) so a request that
// could legitimately generate this much work is refused up front.
const MAX_PROXY_PROMPT_TOKENS = MAX_COMMUNITY_PROMPT_TOKENS;
const MAX_PROXY_COMPLETION_TOKENS = MAX_COMMUNITY_COMPLETION_TOKENS;
// Media proxies report their own meters too, and the text ceilings do not
// name them: video proxies answer with generated seconds, audio proxies with
// transcribed or synthesized seconds, and image proxies with image tokens,
// while embedding proxies bill prompt tokens. The ceilings sit far above any
// legitimate report — the shared video schema caps a requested clip at 120 s
// (flux-3-max up to 20 s, mirelo/sfx up to 120 s of source), the audio routes
// cap uploads at 50 MB (about 7 h of the lowest-bitrate speech), an embedding
// batch is at most 32 inputs, and official image models price orders of
// magnitude below a million tokens per call — while staying far below the
// values a lying endpoint can push.
const MAX_PROXY_VIDEO_SECONDS = 600;
const MAX_PROXY_AUDIO_SECONDS = 36_000;
const MAX_PROXY_IMAGE_TOKENS = 1_000_000;

function isImplausibleProxyUsage(
    eventType: EventType,
    candidate: FallbackCandidate,
    usage: Usage,
): boolean {
    if (candidate.communityEndpoint?.type !== "proxy") {
        return false;
    }
    let prompt = 0;
    let completion = 0;
    let audioSeconds = 0;
    let videoSeconds = 0;
    let imageTokens = 0;
    for (const [type, amount] of Object.entries(usage)) {
        // Checked before it is summed: a negative count would cancel a large
        // one, and text that reads as a number ("0x1") would turn the sum
        // into text, which is never over a ceiling. Number.isFinite does
        // not convert, so only a real number passes.
        if (!Number.isFinite(amount) || amount < 0) return true;
        if (type.startsWith("prompt")) prompt += amount;
        else completion += amount;
        if (type === "promptAudioSeconds" || type === "completionAudioSeconds")
            audioSeconds += amount;
        else if (
            type === "promptVideoSeconds" ||
            type === "completionVideoSeconds"
        )
            videoSeconds += amount;
        else if (
            type === "promptImageTokens" ||
            type === "completionImageTokens"
        )
            imageTokens += amount;
    }
    if (eventType === "generate.text") {
        return (
            prompt > MAX_PROXY_PROMPT_TOKENS ||
            completion > MAX_PROXY_COMPLETION_TOKENS
        );
    }
    // Non-text proxies (video, audio, image, embeddings) bill their own
    // meters: seconds and image tokens on the media modalities, prompt
    // tokens on embeddings. The text completion ceiling is not applied
    // here because a token-priced image report is not a text claim.
    return (
        videoSeconds > MAX_PROXY_VIDEO_SECONDS ||
        audioSeconds > MAX_PROXY_AUDIO_SECONDS ||
        imageTokens > MAX_PROXY_IMAGE_TOKENS ||
        prompt > MAX_PROXY_PROMPT_TOKENS
    );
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
        errorResponseCode: "usage_zero",
        errorMessage: JSON.stringify({
            streamEvents: stream?.streamEvents?.length,
            doneSeen: stream?.doneSeen,
            finishReason,
            contentChars,
            usage: reportedUsage,
        }).slice(0, 1000),
    };
}

function streamErrorClass(code: string | undefined): string {
    if (code === "usage_missing" || code === "usage_invalid") {
        return "UpstreamUsageError";
    }
    if (code === "upstream_stream_error") return "UpstreamStreamError";
    return "UpstreamFinishReasonError";
}

type StreamError = { status: number; code?: string; message?: string };

// Every text protocol carries its terminal error in one of three places:
// Chat `{error}`, Responses `{type:"error", ...}` or
// `{type:"response.failed", response:{error}}`.
function streamErrorObject(event: object): object | undefined {
    const { error, type, response } = event as {
        error?: unknown;
        type?: unknown;
        response?: { error?: unknown };
    };
    const found = error ?? (type === "error" ? event : response?.error);
    return found && typeof found === "object" ? found : undefined;
}

function streamError(raw: unknown): StreamError {
    const { code, message } = (raw ?? {}) as {
        code?: unknown;
        message?: unknown;
    };
    return {
        status: classifyTextApiError(raw ?? {}, 502).status,
        code: typeof code === "string" ? code : undefined,
        message: typeof message === "string" ? message : undefined,
    };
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

function stringifyErrorOutput(output: unknown): string {
    try {
        return JSON.stringify(summarizeStreamForLog(output)).slice(0, 16_000);
    } catch (error) {
        return JSON.stringify({
            error: "error_output_json_stringify_failed",
            message: error instanceof Error ? error.message : String(error),
        });
    }
}

// The fallback loop reports the served candidate as "config.targets[N]" via
// x-fallback-target. A fallback fired whenever N is not the primary index 0.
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

async function* extractResponseStream(
    response: Response,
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

    for await (const event of asyncIteratorStream(eventStream)) {
        if (event.data === "[DONE]") {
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

async function* asyncIteratorStream<T>(
    stream: ReadableStream<T>,
): AsyncGenerator<T> {
    const reader = stream.getReader();
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) return;
            yield value;
        }
    } finally {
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
        ...requestTracking.referrerData,

        modelRequested: requestTracking.modelRequested,
        resolvedModelRequested: requestTracking.resolvedModelRequested,
        modelUsed: responseTracking.modelUsed,
        communityEndpointType: requestTracking.communityEndpointType,
        privateModel,
        privateRoute,
        modelProviderUsed:
            responseTracking.modelProviderUsed ?? requestTracking.modelProvider,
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
        if (
            !Number.isFinite(units) ||
            units <= 0 ||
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

async function extractResponseJsonOutput(
    response: Response,
): Promise<unknown | undefined> {
    // Timestamped TTS JSON contains the complete base64 audio. Billing comes
    // from usage headers, and copying that payload into analytics is wasteful.
    if (
        response.headers.get("x-pollinations-response-format") ===
        "audio-with-timestamps"
    ) {
        return undefined;
    }
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) return undefined;
    try {
        return await response.clone().json();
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
    events: AsyncIterable<unknown>,
    servedModelId?: string,
): Promise<{
    modelUsage: ModelUsage | null;
    output?: unknown;
    contentFilterResults: GenerationEventContentFilterParams;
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
    let doneSeen = false;

    for await (const event of events) {
        if (event === STREAM_DONE) {
            doneSeen = true;
            continue;
        }
        const parseResult = EventSchema.safeParse(event);
        // Optional choice/filter metadata must not invalidate genuine usage.
        const usageResult = EventSchema.shape.usage.safeParse(
            (event as { usage?: unknown } | null)?.usage,
        );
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

        if (usageResult.data) {
            if (usage) {
                log.warn("Multiple usage objects found in event stream");
            }
            usage = openaiUsageToUsage(usageResult.data);
            hasExplicitCacheHit = hasExplicitPromptCacheHit(usageResult.data);
            const eventModel = (event as { model?: unknown } | null)?.model;
            if (typeof eventModel === "string") model = eventModel;
        }

        const responsesUsage = getResponsesEventUsage(event);
        if (responsesUsage) {
            if (usage) {
                log.warn("Multiple usage objects found in event stream");
            }
            usage = responsesUsage.usage;
            hasExplicitCacheHit = responsesUsage.hasExplicitCacheHit;
            model = responsesUsage.model ?? model;
        }
    }

    const contentFilterResults = contentFilterResultsToEventParams({
        promptFilterResults,
        completionFilterResults,
    });

    // Our id wins over the name the provider puts in its chunks: for a
    // community endpoint that name is its upstream's, and after a rescue it
    // belongs to a different owner's model than the one that served.
    const servedModel = servedModelId || model;
    const output =
        streamEvents.length > 0 ? { streamEvents, doneSeen } : undefined;
    if (!servedModel || !usage) {
        log.error("No usage object found in event stream");
        return { modelUsage: null, output, contentFilterResults };
    }

    return {
        modelUsage: {
            model: servedModel,
            usage,
            output,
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
}> {
    const contentType = response.headers.get("content-type") || "";
    if (
        eventType === "generate.text" &&
        requestTracking.streamRequested &&
        response.body instanceof ReadableStream &&
        contentType.includes("text/event-stream")
    ) {
        const eventStream = extractResponseStream(response);
        return await extractUsageAndContentFilterResultsStream(
            eventStream,
            response.headers.get(MODEL_USED_HEADER) ?? undefined,
        );
    }
    return await extractUsageAndContentFilterResultsHeaders(response);
}

type ReferrerData = {
    referrerUrl?: string;
    referrerDomain?: string;
};

function extractReferrerHeader(request: HonoRequest): ReferrerData {
    const referrerUrl = request.header("referer") || undefined;
    const referrerDomain = referrerUrl && safeUrl(referrerUrl)?.hostname;
    return { referrerUrl, referrerDomain };
}

function safeUrl(url: string): URL | null {
    try {
        return new URL(url);
    } catch {
        return null;
    }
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
    errorResponseCode?: string;
    errorSource?: string;
    errorMessage?: string;
    // errorStack and errorDetails removed to reduce D1 memory usage
};

export function collectErrorData(status: number, error?: Error): ErrorData {
    if (status < 400 && !error) return {};
    let source: string | undefined;
    let explicitCode: string | undefined;
    if (error instanceof UpstreamError) {
        source = error.requestUrl?.hostname;
        explicitCode = error.errorCode;
    }
    if (error instanceof PaymentRequiredError) explicitCode = error.errorCode;
    // Note: errorStack and errorDetails removed to reduce D1 memory usage
    // Stack traces and details are still logged but not stored in the database
    return {
        // Prefer the error's explicit code (e.g. content_policy_violation) so
        // analytics can distinguish it from a generic status-derived code.
        errorResponseCode: explicitCode ?? getErrorCode(status),
        errorSource: source,
        errorMessage: error?.message || getDefaultErrorMessage(status),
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
    const status = failure?.upstreamStatus ?? failure?.status;
    return typeof status === "number" ? remapUpstreamStatus(status) : 500;
}
