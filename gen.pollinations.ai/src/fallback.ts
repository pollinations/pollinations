import {
    type CommunityEndpointRuntime,
    isBytePricedSpeech,
    isCommunityFallbackBalanceAllowed,
    isCommunityFallbackPricingAllowed,
    MAX_FALLBACK_TARGETS,
    staticFallbackRejection,
    usesAgentRunToken,
} from "@shared/community-endpoints.ts";
import {
    extractUpstreamMessage,
    getDefaultErrorMessage,
    responseErrorCode,
    typedContentRefusal,
} from "@shared/error.ts";
import { PaymentRequiredError } from "@shared/http/payment-required-error.ts";
import type { ModelDefinition } from "@shared/registry/registry.ts";
import { FALLBACK_TARGET_HEADER } from "@shared/registry/usage-headers.ts";
import { HTTPException } from "hono/http-exception";
import {
    firstContentPolicyMessage,
    providerErrorText,
} from "./image/utils/contentModeration.ts";
import type { GenerationModelEntry } from "./model-registry.ts";
import { INPUT_ERROR_CODES } from "./text/errors.ts";
import { UserImageError } from "./userImage.ts";

/** Formats the served target marker in Portkey's header shape. */
export function formatFallbackTarget(index: number): string {
    return `config.targets[${index}]`;
}

/**
 * Internal-only marker: which declared target served. Must stay
 * non-enumerable so JSON bodies and R2 cache snapshots never leak it.
 */
export function attachFallbackTarget<T extends object>(
    value: T,
    index: number,
): T {
    if (index <= 0) return value;
    Object.defineProperty(value, "fallbackTarget", {
        value: formatFallbackTarget(index),
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return value;
}

/**
 * Non-5xx upstream statuses that make a request move on to the model's next
 * fallback target. Every upstream 5xx retries without needing to be listed.
 *
 * 400 and 422 normally stop the chain. Internal routes can differ in which
 * parameters they accept, so the loop handles their 400s separately.
 * 401/402/403/404 are included because they mean
 * the primary's credentials or upstream model are broken, which the fallback may
 * survive.
 */
export const FALLBACK_ON_STATUS_CODES = [401, 402, 403, 404, 408, 429];

/**
 * Network-level failures — unreachable host, expired cert, refused connection —
 * normally arrive as a TypeError with no status. Workerd instead throws a plain
 * Error for a disconnected fetch (cloudflare/workerd#7195). Match that exact
 * runtime error so application errors and provider HTTP errors stay distinct.
 */
export function isNetworkFailure(error: unknown): boolean {
    return (
        (error instanceof TypeError &&
            /fetch failed|network|connection|socket/i.test(error.message)) ||
        (error instanceof Error &&
            error.constructor === Error &&
            error.message === "Network connection lost." &&
            // Text clients also use plain Error for classified provider failures.
            ![
                (error as UpstreamFailure).status,
                (error as UpstreamFailure).upstreamStatus,
            ].some(
                (status) =>
                    typeof status === "number" &&
                    Number.isInteger(status) &&
                    status >= 100 &&
                    status <= 599,
            ))
    );
}

/**
 * Generation clients preserve the original provider status in `upstreamStatus`
 * when mapping gateway failures (e.g. 429 → 502). Prefer that original status
 * for retries. A successful
 * upstream status is the exception: if its body is malformed, the client wraps
 * that provider failure in a retryable status such as 502.
 */
type UpstreamFailure = {
    status?: unknown;
    upstreamStatus?: unknown;
    details?: unknown;
    message?: string;
    responseBody?: unknown;
};

/**
 * A gateway that could not route to the endpoint at all, as opposed to an
 * upstream that answered.
 *
 * Portkey rejects an endpoint whose host is unreachable, unresolvable or
 * malformed with a 400 carrying its own envelope:
 *
 *     {"status":"failure","message":"Invalid custom host"}
 *
 * A provider's own 400 is proxied through instead and arrives under an `error`
 * key. So the envelope, not the status, is what separates "this endpoint is
 * dead" from "the caller sent a bad request" — and only the former is worth
 * trying the next candidate for. Without this, a community endpoint whose
 * domain lapses never fails over, because the gateway reports it as a 400 and
 * 400 is deliberately excluded above.
 */
function isGatewayRoutingFailure(failure: UpstreamFailure): boolean {
    // The text client attaches the parsed body as `details`, the image client
    // keeps the raw string as `responseBody`. Either can carry the envelope.
    for (const candidate of [failure.details, failure.responseBody]) {
        let body: unknown = candidate;
        if (typeof body === "string") {
            try {
                body = JSON.parse(body);
            } catch {
                // A body we cannot parse is not a shape we can claim to know.
                continue;
            }
        }
        if (
            body &&
            typeof body === "object" &&
            !("error" in body) &&
            (body as { status?: unknown }).status === "failure"
        ) {
            return true;
        }
    }
    return false;
}

/**
 * A provider refusing to serve the region our worker egresses from (Google's
 * "User location is not supported for the API use"). It arrives as a 400, but
 * it says nothing about the caller's request: the same request succeeds from
 * another provider, so the next candidate is worth trying.
 */
const PROVIDER_REGION_BLOCK = /user location is not supported/i;

function isProviderRegionBlock(failure: UpstreamFailure): boolean {
    if (upstreamStatus(failure) !== 400) return false;
    return upstreamFailureText(failure).some(
        (text) => text !== undefined && PROVIDER_REGION_BLOCK.test(text),
    );
}

/** The text client keeps the provider's body in `details`, the image client in `responseBody`. */
function providerErrorCode(failure: UpstreamFailure | undefined) {
    return (
        responseErrorCode(failure?.details) ??
        responseErrorCode(failure?.responseBody)
    );
}

export function upstreamStatus(failure: UpstreamFailure): number | undefined {
    const upstream = failure.upstreamStatus;
    if (typeof upstream === "number" && (upstream < 200 || upstream >= 300)) {
        return upstream;
    }
    return typeof failure.status === "number"
        ? failure.status
        : typeof upstream === "number"
          ? upstream
          : undefined;
}

/**
 * Read provider error fields consistently with the image boundary, without
 * mistaking echoed request inputs for a content-policy rejection.
 */
function upstreamFailureText(failure: UpstreamFailure): (string | undefined)[] {
    const { details } = failure;
    let detailsText: string | null = null;
    if (typeof details === "string") {
        detailsText = details;
    } else if (details) {
        try {
            detailsText = JSON.stringify(details);
        } catch {
            // A details bag we cannot serialize still leaves error.message.
        }
    }
    return [
        providerErrorText(detailsText),
        providerErrorText(
            typeof failure.responseBody === "string"
                ? failure.responseBody
                : undefined,
        ),
        providerErrorText(failure.message),
    ];
}

/**
 * Only a broken upstream is worth another attempt.
 *
 * Content-policy refusals are excluded at any status — routing a moderation
 * rejection to a possibly more permissive endpoint would turn an unbilled 422
 * into a billed generation and bypass the primary's moderation.
 *
 * An error with no upstream status is never retried, which is what keeps our own
 * bugs from being blamed on a fallback: a handler's TypeError, a misconfigured
 * delegating endpoint, a failed secret decryption all reach here as a plain
 * Error and are rethrown untouched.
 */
export function isRetryableFallbackError(error: unknown): boolean {
    if (isNetworkFailure(error)) return true;
    if (!(error instanceof Error)) return false;
    const failure = error as UpstreamFailure;
    const status = upstreamStatus(failure);
    if (!status) return false;
    // Clients may recognize an input/policy rejection inside a provider 5xx/403.
    // Respect that classification instead of retrying the original status.
    if (
        (failure.status === 400 || failure.status === 422) &&
        failure.status !== status
    )
        return false;
    // A dead endpoint reaches us as the gateway's own 400 rather than as a
    // network error, because the gateway is the one that could not connect.
    const gatewayRoutingFailure = isGatewayRoutingFailure(failure);
    const serverError = status >= 500 && status <= 599;
    if (
        !serverError &&
        !FALLBACK_ON_STATUS_CODES.includes(status) &&
        !gatewayRoutingFailure &&
        !isProviderRegionBlock(failure)
    ) {
        return false;
    }
    const refusal =
        typedContentRefusal(failure.details) ??
        typedContentRefusal(failure.responseBody);
    if (refusal !== undefined) return !refusal;
    return !firstContentPolicyMessage(upstreamFailureText(failure));
}

/**
 * When a later model ends the request, its error alone hides why the first one
 * failed, which is usually the error worth reading. Append the first failure's
 * model, provider, status and message, the text the caller would have seen
 * without a fallback, to a copy of the error that answers.
 */
function withFirstFailure(
    error: unknown,
    first: FallbackAttempt | undefined,
): unknown {
    if (!first || first.error === error || !(error instanceof Error))
        return error;
    const cause = first.error as UpstreamFailure;
    const provider = first.candidate.definition?.provider;
    const model = provider
        ? `${first.candidate.id} via ${provider}`
        : first.candidate.id;
    const status = upstreamStatus(cause);
    // Only HTTP errors carry public text. Any other error stays as hidden as
    // it would be without a fallback.
    const reason = isNetworkFailure(cause)
        ? "could not reach the provider"
        : first.error instanceof HTTPException
          ? `failed with ${status}: ${first.error.message}`
          : "failed";
    const own = error.message.trim();
    // A copy, not a mutation: a cached rejection can reach several requests.
    const copy: Error = Object.create(
        Object.getPrototypeOf(error),
        Object.getOwnPropertyDescriptors(error),
    );
    Object.defineProperty(copy, "message", {
        value: `${own ? `${own.replace(/\.?$/, ".")} ` : ""}First attempt (${model}) ${reason}`,
        writable: true,
        configurable: true,
    });
    return copy;
}

/**
 * Exclude local 400s (including billed token limits), reclassified refusals and
 * input the caller has to change.
 */
function isRouteRejection(error: unknown): boolean {
    if (!(error instanceof Error) || error instanceof UserImageError)
        return false;
    const failure = error as UpstreamFailure;
    return (
        failure.upstreamStatus === 400 &&
        failure.status === 400 &&
        !INPUT_ERROR_CODES.includes(providerErrorCode(failure)) &&
        !firstContentPolicyMessage(upstreamFailureText(failure))
    );
}

const NO_REASON = /^(?:400)?\s*(?:bad request|provider returned error)?\.?$/i;

/**
 * A route's 400 that gives no reason at all. Anything else, including provider
 * detail nested under OpenRouter's generic message, may name a caller mistake.
 */
function isUnexplainedRouteRejection(error: unknown): boolean {
    if (!isRouteRejection(error)) return false;
    const { errorCode, message, responseBody } = error as UpstreamFailure & {
        errorCode?: string;
        message: string;
    };
    if (errorCode) return false;
    const body = typeof responseBody === "string" ? responseBody.trim() : "";
    const reason = (body ? extractUpstreamMessage(body) : message).trim();
    if (reason !== getDefaultErrorMessage(400) && !NO_REASON.test(reason))
        return false;
    try {
        return !JSON.parse(body).error?.metadata?.raw;
    } catch {
        return true;
    }
}

/**
 * One model to generate with. The minimal shape every modality needs, so the
 * seam below does not depend on how any one handler reaches its provider.
 */
export type FallbackCandidate = {
    id: string;
    /** Always present alongside `communityEndpoint`: it is what prices it. */
    definition?: ModelDefinition;
    communityEndpoint?: CommunityEndpointRuntime;
    /** Serving registry entry. Absent on the model the caller asked for. */
    entry?: GenerationModelEntry;
    /** The caller named this alternative, rather than a publisher or us. */
    callerListed?: boolean;
};

type PrimaryModel = {
    /** The caller's comma-separated list, or one model. */
    requested?: string;
    resolved: string;
    definition: ModelDefinition;
    communityEndpoint?: CommunityEndpointRuntime;
    fallbackEntries?: GenerationModelEntry[];
};

/**
 * The model the caller asked for, then each declared fallback in order.
 *
 * An absent model means generation was reached without the model middleware, so
 * there is no registry entry and nothing to fall back to — the one attempt still
 * runs against whatever the provider config resolves.
 */
export function fallbackCandidates(
    model: PrimaryModel | undefined,
): FallbackCandidate[] {
    const candidates: FallbackCandidate[] = [
        {
            id: model?.resolved ?? "",
            definition: model?.definition,
            communityEndpoint: model?.communityEndpoint,
        },
    ];
    const callerListed = model?.requested?.includes(",") ?? false;
    for (const entry of model?.fallbackEntries ?? []) {
        candidates.push({
            id: entry.id,
            definition: entry.definition,
            communityEndpoint: entry.communityEndpoint,
            entry,
            callerListed,
        });
    }
    return candidates;
}

function isUsableCommunityFallback(
    from: GenerationModelEntry,
    target: GenerationModelEntry,
): target is GenerationModelEntry {
    if (target.eventType !== from.eventType) return false;
    const primary = from.communityEndpoint;
    if (!primary) return false;
    if (
        !from.supportedEndpoints.every((endpoint) =>
            target.supportedEndpoints.includes(endpoint),
        )
    ) {
        return false;
    }
    const candidate = target.communityEndpoint;
    if (!candidate) {
        return (
            staticFallbackRejection(
                { ...primary, prices: primary },
                target.definition,
            ) === null
        );
    }
    if (primary.modality !== candidate.modality) return false;
    if (usesAgentRunToken(candidate)) return false;
    if (primary.imagePricing !== candidate.imagePricing) return false;
    if (isBytePricedSpeech(primary) !== isBytePricedSpeech(candidate))
        return false;
    if (!isCommunityFallbackBalanceAllowed(primary, candidate)) return false;
    return isCommunityFallbackPricingAllowed(primary, candidate);
}

/** Resolves every model's declared ids once, before the request hot path. */
export function linkFallbackEntries(
    entries: GenerationModelEntry[],
    byIdOrAlias: Map<string, GenerationModelEntry>,
): void {
    for (const entry of entries) {
        const configured = entry.definition.fallbacks ?? [];
        const declared = entry.communityEndpoint
            ? configured.slice(0, MAX_FALLBACK_TARGETS)
            : configured;
        const targets: GenerationModelEntry[] = [];

        for (const targetId of declared) {
            const target = byIdOrAlias.get(targetId);
            if (!target || target === entry) continue;
            if (entry.communityEndpoint) {
                const targetEndpoint = target.communityEndpoint;
                if (
                    targetEndpoint &&
                    targetEndpoint.visibility !== "public" &&
                    entry.communityEndpoint.ownerUserId !==
                        targetEndpoint.ownerUserId
                ) {
                    continue;
                }
                if (!isUsableCommunityFallback(entry, target)) continue;
            }
            if (targets.some((linked) => linked.id === target.id)) continue;
            targets.push({ ...target, fallbackEntries: undefined });
        }

        entry.fallbackEntries = targets.length > 0 ? targets : undefined;
    }
}

const skippedModels = new WeakMap<object, () => void>();

/**
 * Marks a local refusal that skips only its own model, like a payment refusal.
 * `onAnswer` runs only if this refusal ends up answering the request.
 */
export function skipsModel<E extends object>(
    error: E,
    onAnswer: () => void = () => {},
): E {
    skippedModels.set(error, onAnswer);
    return error;
}

// Admission can reserve a slot for the lifetime of this provider attempt.
type AttemptAdmission =
    | Promise<void>
    | Promise<(() => Promise<void>) | undefined>;

/** One upstream call in the fallback loop, in order. */
export type FallbackAttempt = {
    candidate: FallbackCandidate;
    startedAt: Date;
    endedAt: Date;
    error?: unknown;
    /** True when this call served or ended the request. */
    settled: boolean;
};

/**
 * Runs `attempt` against each candidate until one succeeds.
 *
 * Authentication is reused across attempts. Each model in a caller's list
 * checks its own balance rules immediately before its attempt, and one the
 * caller can't afford is skipped like one their key may not use. Each list
 * position is tried once; callers may explicitly repeat a model.
 *
 * Every upstream call is appended to `attempts`, including the one that serves
 * or ends the request. Recording is not the same as retrying: this loop decides
 * only which candidate to try next, and leaves what any of it means to whoever
 * reads the ordered trace.
 *
 * Safe for streaming: the clients throw before returning a body, so a failed
 * attempt has sent the caller nothing.
 */
export async function withModelFallback<
    T,
    Candidate extends FallbackCandidate = FallbackCandidate,
>(
    candidates: Candidate[],
    attempt: (candidate: Candidate) => Promise<T>,
    attempts?: FallbackAttempt[],
    beforeAttempt?: (candidate: Candidate) => AttemptAdmission,
    shouldFallback: (
        error: unknown,
        candidate: Candidate,
    ) => boolean = isRetryableFallbackError,
): Promise<{ result: T; candidate: Candidate; index: number }> {
    let refusal: unknown;
    let failure: FallbackAttempt | undefined;
    let first: FallbackAttempt | undefined;
    for (const [index, candidate] of candidates.entries()) {
        // Internal routes share the primary's wallet hold. Only an upstream
        // failure can trigger one. Caller-listed alternatives have their own holds.
        if (
            index > 0 &&
            !failure &&
            candidate.definition?.fallbackOnly &&
            !candidate.callerListed
        )
            continue;
        // The request must stay in a region. No declared backup guarantees one,
        // so only a model the caller listed may run next.
        if (
            !candidate.callerListed &&
            providerErrorCode(failure?.error as UpstreamFailure | undefined) ===
                "data_residency_mismatch"
        )
            continue;
        const statuses = candidate.definition?.fallbackOnStatuses;
        if (statuses) {
            const status =
                failure?.error instanceof Error
                    ? upstreamStatus(failure.error)
                    : undefined;
            if (status === undefined || !statuses.includes(status)) continue;
        }
        // Local gates are not upstream failures and must not trigger or be
        // attributed to another fallback candidate. A payment refusal only
        // skips its own model.
        let release: Awaited<AttemptAdmission>;
        try {
            release = await beforeAttempt?.(candidate);
        } catch (error) {
            if (
                !(error instanceof PaymentRequiredError) &&
                !skippedModels.has(error as object)
            )
                throw error;
            refusal ??= error;
            continue;
        }
        // Timed from this attempt's own start. Measured from the request's, a
        // second attempt would report the first one's timeout as part of its
        // own latency.
        const startedAt = new Date();
        try {
            const result = await attempt(candidate);
            attempts?.push({
                candidate,
                startedAt,
                endedAt: new Date(),
                settled: true,
            });
            return { result, candidate, index };
        } catch (error) {
            const retry =
                shouldFallback(error, candidate) ||
                (failure !== undefined &&
                    candidate.definition?.fallbackOnly === true &&
                    isRouteRejection(error));
            failure = {
                candidate,
                error,
                startedAt,
                endedAt: new Date(),
                settled: !retry,
            };
            first ??= failure;
            attempts?.push(failure);
            if (failure.settled) throw withFirstFailure(error, first);
        } finally {
            if (release) await release();
        }
    }
    // The last model that ran ends the request. Only when every model was
    // skipped does the first refusal answer.
    if (failure) {
        failure.settled = true;
        const error = withFirstFailure(failure.error, first);
        // The requested model's provider broke, so an internal route's
        // unexplained 400 does not make this the caller's mistake.
        if (
            failure !== first &&
            failure.candidate.definition?.fallbackOnly &&
            isUnexplainedRouteRejection(failure.error)
        )
            Object.assign(error as Error, { status: 502 });
        throw error;
    }
    if (refusal) {
        skippedModels.get(refusal as object)?.();
        throw refusal;
    }
    // Unreachable: the primary is always the first candidate.
    throw new Error("Model fallback needs at least one candidate");
}

/** Runs a response-producing handler and marks which model actually served. */
export async function withModelFallbackResponse(
    model: PrimaryModel,
    attempt: (candidate: FallbackCandidate) => Promise<Response>,
    attempts?: FallbackAttempt[],
    beforeAttempt?: (candidate: FallbackCandidate) => AttemptAdmission,
    shouldFallback?: (error: unknown, candidate: FallbackCandidate) => boolean,
): Promise<Response> {
    const { result, index } = await withModelFallback(
        fallbackCandidates(model),
        attempt,
        attempts,
        beforeAttempt,
        shouldFallback,
    );
    if (index > 0) {
        result.headers.set(FALLBACK_TARGET_HEADER, formatFallbackTarget(index));
    }
    return result;
}
