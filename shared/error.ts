import { getLogger, type Logger } from "@logtape/logtape";
import { APIError } from "better-auth";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { RequestIdVariables } from "hono/request-id";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { isD1Overloaded } from "./d1-calls.ts";
import {
    getTinybirdDatasourceIngestUrl,
    sendErrorEventToTinybird,
    type TinybirdErrorEvent,
} from "./events.ts";
import { PaymentRequiredError } from "./http/payment-required-error.ts";
import { PermissionRequiredError } from "./http/permission-required-error.ts";
import { ValidationError } from "./http/validation-error.ts";
import {
    collectRequestInputs,
    type RequestInputs,
    stringifyRequestInputs,
} from "./observability/request-inputs.ts";
import type { PricingInput } from "./registry/cost-variants.ts";
import type { Usage } from "./registry/registry.ts";
import { getRoutePath } from "./util.ts";

export type ErrorVariables = {
    error?: Error;
};

type ErrorHandlerEnv = {
    Bindings: {
        ENVIRONMENT: string;
        TINYBIRD_INGEST_URL: string;
        TINYBIRD_INGEST_TOKEN: string;
    };
    Variables: RequestIdVariables & ErrorVariables;
};

export type UpstreamHeaders = Record<string, string>;

type UpstreamErrorOptions = {
    res?: Response;
    message?: string;
    cause?: unknown;
    requestUrl?: URL;
    requestBody?: unknown;
    upstreamStatus?: number;
    responseBody?: string;
    upstreamHeaders?: UpstreamHeaders;
    /**
     * Overrides the status-derived error code in the response envelope. Used to
     * surface a stable, machine-readable code (e.g. `content_policy_violation`)
     * that callers can detect regardless of the HTTP status.
     */
    errorCode?: OverrideErrorCode;
    /**
     * Usage the provider billed even though the request failed, such as an
     * xAI video rejected after generation. Tracking charges it.
     */
    billedUsage?: Usage;
    /**
     * The URL points at a third-party community endpoint rather than a
     * platform-managed provider. Their hostname and raw error body must not
     * reach arbitrary callers: the hostname enables direct attacks on the
     * publisher's server (bypassing our rate limits and safety features), and
     * the body is a response-amplification channel. Server-side logs keep the
     * full values; only the client response is redacted.
     */
    redactUpstream?: boolean;
    /**
     * Trusted provider receipt for a failed-but-charged generation, such as a
     * SUCCEEDED Replicate run whose artifact download failed, or a fal 200
     * whose billable-units header was read before the body failed to parse.
     * Settles units x unitCost independent of token usage, for models whose
     * price lives in a providerBilling-keyed billing adjustment.
     */
    billedProviderBilling?: ProviderBillingReceipt;
    /**
     * Trusted provider billing receipt already charged before a post-response
     * validation failure (e.g., Vercel AI Gateway cost). Tracking charges it.
     */
    providerBilling?: PricingInput["providerBilling"];
};

/** A trusted provider receipt: billable units and the per-unit provider cost. */
export type ProviderBillingReceipt = {
    units: number;
    unitCost: number;
};

/** Public HTTP failure plus original provider diagnostics. Bodies are not redacted or truncated. */
export class UpstreamError extends HTTPException {
    public override readonly name: string = "UpstreamError";
    public readonly requestUrl?: URL;
    public readonly requestBody?: unknown;
    public readonly upstreamStatus?: number;
    public readonly responseBody?: string;
    public readonly upstreamHeaders?: UpstreamHeaders;
    public readonly errorCode?: OverrideErrorCode;
    public readonly billedUsage?: Usage;
    public readonly redactUpstream?: boolean;
    public readonly billedProviderBilling?: ProviderBillingReceipt;
    public readonly providerBilling?: PricingInput["providerBilling"];

    constructor(status: ContentfulStatusCode, options?: UpstreamErrorOptions) {
        super(status, options);
        this.requestUrl = options?.requestUrl;
        this.requestBody = options?.requestBody;
        this.upstreamStatus = options?.upstreamStatus;
        this.responseBody = options?.responseBody;
        this.upstreamHeaders = options?.upstreamHeaders;
        this.errorCode = options?.errorCode;
        this.billedUsage = options?.billedUsage;
        this.redactUpstream = options?.redactUpstream;
        this.billedProviderBilling = options?.billedProviderBilling;
        this.providerBilling = options?.providerBilling;
    }

    /** Keep the provider status for diagnostics and retries; expose gateway failures as 5xx. */
    static fromProvider(status: number, options: UpstreamErrorOptions) {
        return new UpstreamError(remapUpstreamStatus(status), {
            ...options,
            upstreamStatus: status,
        });
    }}

/**
 * Attach a trusted provider receipt to a post-paid failure. A generation whose
 * paid event already happened (a SUCCEEDED Replicate run, a fal 200 with a
 * readable billable-units header) must settle even when the response never
 * completes — pass the receipt from that point on and rethrow through here.
 * Prediction-phase failures (receipt undefined) pass through untouched: the
 * provider charged nothing. Raw non-UpstreamError throws (torn body reads,
 * JSON parse failures) are wrapped as 502s carrying the receipt, because the
 * platform still owes the provider for the completed run.
 */
export function withProviderBilling(
    error: unknown,
    receipt: ProviderBillingReceipt | undefined,
): unknown {
    if (!receipt) {
        return error;
    }
    if (error instanceof UpstreamError) {
        if (error.billedProviderBilling || error.billedUsage) {
            return error;
        }
        return new UpstreamError(error.status, {
            message: error.message,
            cause: error,
            requestUrl: error.requestUrl,
            requestBody: error.requestBody,
            upstreamStatus: error.upstreamStatus,
            responseBody: error.responseBody,
            upstreamHeaders: error.upstreamHeaders,
            errorCode: error.errorCode,
            billedProviderBilling: receipt,
        });
    }
    return UpstreamError.fromProvider(502, {
        message: `Paid generation output read failed: ${
            error instanceof Error ? error.message : String(error)
        }`,
        cause: error,
        billedProviderBilling: receipt,
    });
}

const REDACTED_HEADER_VALUE = "[redacted]";
const SENSITIVE_HEADER_NAME =
    /(^|[-_])(authorization|cookie|api[-_]?key|token|secret)([-_]|$)/i;

/** Preserves upstream response headers while redacting credential-bearing values. */
export function collectUpstreamHeaders(
    headers: Headers,
): UpstreamHeaders | undefined {
    const entries = Array.from(headers.entries(), ([name, value]) => [
        name,
        SENSITIVE_HEADER_NAME.test(name) ? REDACTED_HEADER_VALUE : value,
    ]);

    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export async function ensureUpstreamOk(
    response: Response,
    requestUrl: string | URL,
    { redactUpstream = false }: { redactUpstream?: boolean } = {},
): Promise<Response> {
    if (response.ok) return response;
    let responseBody: string | undefined;
    let cause: unknown;
    try {
        responseBody = await response.text();
    } catch (error) {
        cause = error;
    }
    const rawMessage =
        (responseBody && extractUpstreamMessage(responseBody)) ||
        (cause instanceof Error
            ? cause.message
            : getDefaultErrorMessage(response.status));
    throw UpstreamError.fromProvider(response.status, {
        message: rawMessage,
        requestUrl:
            typeof requestUrl === "string" ? new URL(requestUrl) : requestUrl,
        responseBody,
        cause,
        upstreamHeaders: collectUpstreamHeaders(response.headers),
        redactUpstream,
    });
}

function extractUpstreamMessage(body: string): string {
    try {
        const parsed = JSON.parse(body);
        const extracted =
            parsed?.details?.error?.message ||
            parsed?.error?.message ||
            parsed?.message ||
            (typeof parsed?.error === "string" ? parsed.error : null);
        if (typeof extracted === "string" && extracted) return extracted;
    } catch {
        // Not JSON — fall through to raw body
    }
    return body;
}

/**
 * Stable, machine-readable codes for failures involving a user-supplied image
 * (URL or upload). Values are OpenAI `ResponseErrorCode` names so callers can
 * branch on a code instead of parsing our error prose. All are returned with
 * HTTP 400 — a bad user-supplied image is a client error, never an upstream one.
 */
export type ImageInputErrorCode =
    | "failed_to_download_image"
    | "invalid_image_url"
    | "image_too_large"
    | "unsupported_image_media_type";

/**
 * Codes we emit in place of the status-derived code, keyed by the status they
 * are emitted with. The response envelope's `code` is therefore not always
 * `getErrorCode(status)`, and the published schema must say so. `errorCode`
 * is typed from this map, so a code missing here fails the typecheck.
 */
const OVERRIDE_ERROR_CODES = {
    402: [
        "KEY_BUDGET_EXHAUSTED",
        "INSUFFICIENT_BALANCE",
        "QUEST_POLLEN_RESTRICTED",
        "QUEST_POLLEN_ONLY",
    ],
    400: [
        "content_blocked",
        // Vertex, Vercel Google and xAI video moderation; the rest use 422.
        "content_policy_violation",
        "failed_to_download_image",
        "invalid_image_url",
        "image_too_large",
        "unsupported_image_media_type",
        "context_length_exceeded",
        "output_token_limit_exceeded",
        "unsupported_parameter",
    ],
    422: ["content_policy_violation"],
    429: ["community_model_rate_limit", "CONCURRENCY_LIMIT"],
    502: ["empty_response"],
    503: ["provider_rate_limit"],
} as const;

export type OverrideErrorCode =
    (typeof OVERRIDE_ERROR_CODES)[keyof typeof OVERRIDE_ERROR_CODES][number];

export function getErrorCodesForStatus(status: number): [string, ...string[]] {
    const overrides: Record<number, readonly string[]> = OVERRIDE_ERROR_CODES;
    return [getErrorCode(status), ...(overrides[status] ?? [])];
}

const GenericErrorDetailsSchema = z
    .object({
        name: z.string(),
        upstreamStatus: z.number().int().optional(),
        upstreamHost: z.string().optional(),
        upstreamBody: z
            .string()
            .describe(
                "Original provider response body, without redaction or truncation.",
            )
            .optional(),
    })
    .meta({ $id: "ErrorDetails" });

const ValidationErrorDetailsSchema = z
    .object({
        name: z.string(),
        formErrors: z.array(z.string()),
        fieldErrors: z.record(z.string(), z.array(z.string())),
    })
    .meta({ $id: "ValidationErrorDetails" });

const FixUrlSchema = z
    .string()
    .describe(
        "Page where the API key's owner can fix this error, such as allowing a model, raising the key budget or topping up.",
    )
    .optional();

export function createErrorResponseSchema(
    status: ContentfulStatusCode,
): z.ZodObject {
    // An upstream input error keeps its 400 status but carries upstream details,
    // so a 400 has two possible shapes.
    const errorDetailsSchema =
        status === 400
            ? z.union([ValidationErrorDetailsSchema, GenericErrorDetailsSchema])
            : GenericErrorDetailsSchema;
    return z.object({
        status: z.literal(status),
        success: z.literal(false),
        error: z.object({
            code: z.enum(getErrorCodesForStatus(status)),
            message: z.union([
                z.literal(getDefaultErrorMessage(status)),
                z.string(),
            ]),
            timestamp: z.string(),
            // Only sent when there are details, e.g. validation or upstream errors.
            details: errorDetailsSchema.optional(),
            requestId: z.string().optional(),
            fixUrl: FixUrlSchema,
        }),
    });
}

export const GenericErrorResponseSchema = z.object({
    status: z.number().int().min(100).max(599),
    success: z.boolean(),
    error: z.object({
        code: z.string(),
        message: z.string(),
        timestamp: z.string(),
        details: GenericErrorDetailsSchema.optional(),
        requestId: z.string().optional(),
        fixUrl: FixUrlSchema,
    }),
});

const ErrorResponseSchema = z.discriminatedUnion("status", [
    createErrorResponseSchema(400),
    GenericErrorResponseSchema,
]);

type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

type ServerErrorEnvelope = {
    kind: "server_error";
    severity: "error";
    timestamp: string;
    requestId?: string;
    environment?: string;
    routePath: string;
    method: string;
    status: number;
    durationMs?: number;
    errorCode: string;
    errorClass: string;
    message: string;
    stack?: string;
    upstreamHost?: string;
    upstreamStatus?: number;
    upstreamBody?: string;
    edgeColo?: string;
    upstreamHeaders?: UpstreamHeaders;
    modelRequested?: string;
    resolvedModelRequested?: string;
    requestInputs?: RequestInputs;
    userId?: string;
    userTier?: string;
    apiKeyId?: string;
};

const MAX_ERROR_MESSAGE_LENGTH = 2000;
const MAX_STACK_LENGTH = 12000;
const MAX_UPSTREAM_BODY_LENGTH = 16000;

// Drizzle/D1 errors embed the failing SQL text and its bound parameters, which
// include stored API key hashes. They belong in the logs, never in a response.
const QUERY_ERROR_PATTERN = /Failed query:|\nparams: /;

export async function handleError<TEnv extends ErrorHandlerEnv>(
    err: Error,
    c: Context<TEnv>,
) {
    // Use getLogger directly instead of c.get("log"). The error handler must
    // never depend on logger middleware having run successfully — getLogger is
    // idempotent (returns the same singleton for the same category).
    const log = getLogger(["hono"]);
    const timestamp = new Date().toISOString();

    // Set the error on the context for it to be tracked
    c.set("error", err);

    // D1 runs one query at a time and refuses work while its queue is full,
    // usually for a few seconds. Ask clients to back off instead of retrying,
    // whichever error wraps the overload.
    if (isD1Overloaded(err)) {
        await emitServerError(c, err, 503, timestamp, log);
        c.header("Retry-After", "5");
        return c.json(createInternalErrorResponse(err, 503, timestamp), 503);
    }

    if (err instanceof UpstreamError) {
        const status = err.status;
        if (status >= 500)
            await emitServerError(c, err, status, timestamp, log);
        else {
            log.trace("UpstreamError: {message}", {
                message: err.message || getDefaultErrorMessage(err.status),
            });
        }
        if (err.errorCode === "provider_rate_limit") {
            const retryAfter = providerRetryAfter(err);
            if (retryAfter) c.header("Retry-After", retryAfter);
        }
        return c.json(
            createUpstreamErrorResponse(err, status, timestamp),
            status,
        );
    }

    if (err instanceof HTTPException) {
        const status = err.status;
        if (status >= 500)
            await emitServerError(c, err, status, timestamp, log);
        else {
            log.trace("HttpException: {message}", {
                message: err.message || getDefaultErrorMessage(err.status),
            });
        }
        if (
            err instanceof PaymentRequiredError &&
            err.errorCode === "CONCURRENCY_LIMIT"
        ) {
            c.header("Retry-After", "2");
        }
        return c.json(
            createErrorResponse(err, status, timestamp, {
                code:
                    err instanceof PaymentRequiredError
                        ? err.errorCode
                        : undefined,
                fixUrl:
                    err instanceof PaymentRequiredError ||
                    err instanceof PermissionRequiredError
                        ? err.fixUrl
                        : undefined,
            }),
            status,
        );
    }

    if (err instanceof APIError) {
        const status = err.statusCode as ContentfulStatusCode;
        if (status >= 500)
            await emitServerError(c, err, status, timestamp, log);
        else log.trace("APIError: {error}", { error: err });
        return c.json(createErrorResponse(err, status, timestamp), status);
    }

    if (err instanceof ValidationError) {
        const status = 400;
        const response = createValidationErrorResponse(err, status, timestamp);
        log.trace("ValidationError: {error}", { error: err });
        return c.json(response, status);
    }

    const status = 500;
    await emitServerError(c, err, status, timestamp, log);
    const response = createInternalErrorResponse(err, status, timestamp);
    return c.json(response, status);
}

/**
 * Creates a standardized error response
 */
function createErrorResponse(
    error: Error,
    status: ContentfulStatusCode,
    timestamp: string,
    {
        details,
        code,
        fixUrl,
        message,
    }: {
        details?: Record<string, unknown>;
        code?: OverrideErrorCode;
        fixUrl?: string;
        message?: string;
    } = {},
): ErrorResponse {
    return {
        success: false,
        error: {
            message: message ?? publicErrorMessage(error, status),
            code: code ?? getErrorCode(status),
            timestamp,
            ...(details && { details }),
            ...(fixUrl && { fixUrl }),
        },
        status,
    };
}

/**
 * A 5xx body may carry the error message, but a database failure describes the
 * query and its bound parameters. `emitServerError` has already logged the full
 * error, so answer with the generic message instead of leaking the SQL text and
 * stored API key hashes.
 */
function publicErrorMessage(
    error: Error,
    status: ContentfulStatusCode,
): string {
    const message = error.message || getDefaultErrorMessage(status);
    return status >= 500 && QUERY_ERROR_PATTERN.test(message)
        ? getDefaultErrorMessage(status)
        : message;
}

function createValidationErrorResponse(
    error: ValidationError,
    status: ContentfulStatusCode,
    timestamp: string,
): ErrorResponse {
    const flatErrors = z.flattenError(error.zodError);
    return createErrorResponse(error, status, timestamp, {
        details: { name: error.name, ...flatErrors },
    });
}

// Unexpected errors can carry any internal detail, not only query dumps.
// Callers get the default message; the server_error log keeps the error.
function createInternalErrorResponse(
    error: Error,
    status: ContentfulStatusCode,
    timestamp: string,
): ErrorResponse {
    return createErrorResponse(error, status, timestamp, {
        details: { name: error.name },
        message: getDefaultErrorMessage(status),
    });
}

/** Providers can supply Retry-After, milliseconds, or a delay in the TPM error. */
function providerRetryAfter(error: UpstreamError): string | undefined {
    const standard = error.upstreamHeaders?.["retry-after"];
    if (
        standard &&
        (/^\d+$/.test(standard) || Number.isFinite(Date.parse(standard)))
    )
        return standard;
    const ms = error.upstreamHeaders?.["retry-after-ms"];
    if (ms && /^\d+$/.test(ms)) return String(Math.ceil(Number(ms) / 1000));
    const delay = /please try again in (\d+(?:\.\d+)?)(ms|s)\b/i.exec(
        error.message,
    );
    if (delay)
        return String(
            Math.ceil(
                Number(delay[1]) / (delay[2].toLowerCase() === "ms" ? 1000 : 1),
            ),
        );
    return undefined;
}

function createUpstreamErrorResponse(
    error: UpstreamError,
    status: ContentfulStatusCode,
    timestamp: string,
): ErrorResponse {
    // Community endpoints are third-party servers. Their hostname and raw
    // error body never go to callers (see UpstreamErrorOptions.redactUpstream);
    // server-side logs keep the full diagnostics for debugging.
    return createErrorResponse(error, status, timestamp, {
        details: {
            name: error.name,
            upstreamStatus: error.upstreamStatus,
            upstreamHost: error.redactUpstream
                ? undefined
                : error.requestUrl?.hostname,
            upstreamBody: error.redactUpstream
                ? undefined
                : error.responseBody,
        },
        code: error.errorCode,
        message:
            error.errorCode === "context_length_exceeded"
                ? "The input exceeds the model’s context window. Shorten it before retrying."
                : error.errorCode === "provider_rate_limit"
                  ? "The model provider is temporarily rate limited. Space out requests and retry with backoff."
                  : undefined,
    });
}

/**
 * Remap upstream statuses that are our operational concern (auth, routing,
 * quota, conflicts, deleted upstreams, proxy timeouts) to 502 Bad Gateway. Leaves input-content
 * errors (400/413/415/422) as-is since those can reflect user input we failed to
 * validate.
 */
export function remapUpstreamStatus(status: number): ContentfulStatusCode {
    // A timeout waiting on our provider is a gateway failure, not a caller's
    // incomplete request. Keep upstreamStatus separately for retry decisions.
    if (status === 408) return 504;
    const remapTo502 = new Set([401, 402, 403, 404, 409, 410, 429, 524]);
    if (remapTo502.has(status)) return 502;
    return status as ContentfulStatusCode;
}

export function getErrorCode(status: number): string {
    const codes: Record<number, string> = {
        400: "BAD_REQUEST",
        401: "UNAUTHORIZED",
        402: "PAYMENT_REQUIRED",
        403: "FORBIDDEN",
        404: "NOT_FOUND",
        405: "METHOD_NOT_ALLOWED",
        408: "REQUEST_TIMEOUT",
        409: "CONFLICT",
        410: "GONE",
        413: "PAYLOAD_TOO_LARGE",
        415: "UNSUPPORTED_MEDIA_TYPE",
        422: "UNPROCESSABLE_ENTITY",
        426: "UPGRADE_REQUIRED",
        429: "RATE_LIMITED",
        500: "INTERNAL_ERROR",
        502: "BAD_GATEWAY",
        503: "SERVICE_UNAVAILABLE",
        504: "GATEWAY_TIMEOUT",
    };
    return codes[status] || "UNKNOWN_ERROR";
}

export const KNOWN_ERROR_STATUS_CODES = [
    400, 401, 402, 403, 404, 405, 408, 409, 410, 413, 415, 422, 426, 429, 500,
    502, 503, 504,
] as const;

export type ErrorStatusCode = (typeof KNOWN_ERROR_STATUS_CODES)[number];

export function getDefaultErrorMessage(status: number): string {
    const messages: Record<number, string> = {
        400: "Something was wrong with the input data, check the details for more info.",
        401: "Authentication required. Please provide an API key via Authorization header (Bearer token) or ?key= query parameter.",
        402: "Check the account balance and key budget.",
        403: "Access denied! You don't have the required permissions for this resource or model.",
        404: "Oh no, there's nothing here.",
        405: "That HTTP method isn't supported here. Please check the API docs.",
        408: "The request was not received in time.",
        409: "Something with these details already exists. Maybe update it instead?",
        410: "This resource is no longer available.",
        413: "The request payload is too large. Reduce its size and try again.",
        415: "The request media type isn't supported.",
        422: "Your request looks good, but some required fields are missing or invalid.",
        426: "This endpoint requires a WebSocket upgrade request.",
        429: "You're making requests too quickly. Please slow down a bit.",
        500: "Oh snap, something went wrong on our end. We're on it!",
        502: "We couldn't reach our backend services. Please try again shortly.",
        503: "We're temporarily down for maintenance. Sorry about that!",
        504: "The upstream service did not respond in time.",
    };
    return messages[status] || "UNKNOWN_ERROR";
}

/**
 * Reports a 5xx that never reached `handleError`, such as one Better Auth
 * answered itself. Its request inputs stay out: auth requests carry OAuth
 * codes and client secrets.
 */
export async function reportServerError<TEnv extends ErrorHandlerEnv>(
    c: Context<TEnv>,
    error: Error,
    status: number,
): Promise<void> {
    const timestamp = new Date().toISOString();
    await emitServerError(c, error, status, timestamp, getLogger(["hono"]), {
        withInputs: false,
    });
}

async function emitServerError<TEnv extends ErrorHandlerEnv>(
    c: Context<TEnv>,
    error: Error,
    status: number,
    timestamp: string,
    log: Logger,
    { withInputs = true } = {},
): Promise<void> {
    const envelope = await createServerErrorEnvelope(
        c,
        error,
        status,
        timestamp,
        withInputs,
    );
    log.error(
        "server_error route={routePath} status={status} class={errorClass}",
        envelope,
    );

    c.executionCtx.waitUntil(
        sendErrorEventToTinybird(
            toTinybirdErrorEvent(envelope),
            getTinybirdDatasourceIngestUrl(
                c.env.TINYBIRD_INGEST_URL,
                "error_event",
            ),
            c.env.TINYBIRD_INGEST_TOKEN,
            log,
        ),
    );
}

async function createServerErrorEnvelope<TEnv extends ErrorHandlerEnv>(
    c: Context<TEnv>,
    error: Error,
    status: number,
    timestamp: string,
    withInputs: boolean,
): Promise<ServerErrorEnvelope> {
    const vars = c.var as Partial<{
        auth: {
            user?: { id?: string; tier?: string };
            apiKey?: { id?: string };
        };
        model: {
            requested: string;
            resolved: string;
        };
        requestStartedAt: number;
    }>;
    const message =
        truncateString(
            error.message || getDefaultErrorMessage(status),
            MAX_ERROR_MESSAGE_LENGTH,
        ) || getDefaultErrorMessage(status);
    const stack = truncateString(stackWithCause(error), MAX_STACK_LENGTH);
    const resolvedRoutePath = getRoutePath(c);
    const edgeColo = (
        c.req.raw as Request & {
            cf?: { colo?: string };
        }
    ).cf?.colo;

    return {
        kind: "server_error",
        severity: "error",
        timestamp,
        requestId: c.get("requestId"),
        environment: c.env.ENVIRONMENT,
        routePath: resolvedRoutePath,
        method: c.req.method,
        status,
        durationMs:
            vars.requestStartedAt === undefined
                ? undefined
                : Date.now() - vars.requestStartedAt,
        errorCode: getErrorCode(status),
        errorClass: error.name,
        message,
        stack,
        upstreamHost:
            error instanceof UpstreamError
                ? error.requestUrl?.hostname
                : undefined,
        upstreamStatus:
            error instanceof UpstreamError ? error.upstreamStatus : undefined,
        upstreamBody:
            error instanceof UpstreamError
                ? truncateString(error.responseBody, MAX_UPSTREAM_BODY_LENGTH)
                : undefined,
        edgeColo,
        upstreamHeaders:
            error instanceof UpstreamError ? error.upstreamHeaders : undefined,
        modelRequested: vars.model?.requested,
        resolvedModelRequested: vars.model?.resolved,
        requestInputs: withInputs ? await collectRequestInputs(c) : undefined,
        userId: vars.auth?.user?.id,
        userTier: vars.auth?.user?.tier,
        apiKeyId: vars.auth?.apiKey?.id,
    };
}

function stackWithCause(error: Error): string | undefined {
    const cause = error.cause;
    if (!(cause instanceof Error) && typeof cause !== "string") {
        return error.stack;
    }
    const properties = cause as Error & Record<string, unknown>;
    const flags = ["durableObjectReset", "overloaded", "retryable"]
        .filter((key) => typeof properties[key] === "boolean")
        .map((key) => `${key}=${properties[key]}`)
        .join(" ");
    const detail =
        cause instanceof Error
            ? cause.stack || `${cause.name}: ${cause.message}`
            : cause;
    // Put the underlying failure first so truncation keeps the useful detail.
    // Do not serialize arbitrary error properties or traverse cause chains.
    return `Caused by: ${flags}\n${detail}\nWrapped by: ${error.stack ?? error.message}`;
}

function toTinybirdErrorEvent(
    envelope: ServerErrorEnvelope,
): TinybirdErrorEvent {
    return {
        timestamp: envelope.timestamp,
        kind: envelope.kind,
        severity: envelope.severity,
        request_id: envelope.requestId,
        environment: envelope.environment,
        route_path: envelope.routePath,
        method: envelope.method,
        status: envelope.status,
        duration_ms: envelope.durationMs,
        error_code: envelope.errorCode,
        error_class: envelope.errorClass,
        message: envelope.message,
        stack: envelope.stack,
        upstream_host: envelope.upstreamHost,
        upstream_status: envelope.upstreamStatus,
        upstream_body: envelope.upstreamBody,
        edge_colo: envelope.edgeColo,
        upstream_headers: envelope.upstreamHeaders
            ? JSON.stringify(envelope.upstreamHeaders)
            : undefined,
        model_requested: envelope.modelRequested,
        resolved_model_requested: envelope.resolvedModelRequested,
        request_inputs: stringifyRequestInputs(envelope.requestInputs),
        user_id: envelope.userId,
        user_tier: envelope.userTier,
        api_key_id: envelope.apiKeyId,
    };
}

function truncateString(
    value: string | undefined,
    maxLength: number,
): string | undefined {
    if (!value) return undefined;
    if (value.length <= maxLength) return value;
    return `${value.slice(0, maxLength)}...`;
}
