import { getLogger, type Logger } from "@logtape/logtape";
import { APIError } from "better-auth";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { RequestIdVariables } from "hono/request-id";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { d1ErrorKind, isD1Overloaded } from "./d1-calls.ts";
import {
    getTinybirdDatasourceIngestUrl,
    sendErrorEventToTinybird,
    type TinybirdErrorEvent,
} from "./events.ts";
import { PaymentRequiredError } from "./http/payment-required-error.ts";
import { PermissionRequiredError } from "./http/permission-required-error.ts";
import { ValidationError } from "./http/validation-error.ts";
import type { PricingInput } from "./registry/cost-variants.ts";
import type { Usage } from "./registry/registry.ts";
import { readResponseText } from "./response-bytes.ts";
import { getRoutePath } from "./util.ts";

export type ErrorVariables = {
    error?: Error;
    skippedPaidFallback?: PaymentRequiredError;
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

// Only these diagnostics can reach telemetry. Keep the two Infra Watch
// endpoint allowlists in sync when adding a label.
const UPSTREAM_DIAGNOSTICS = [
    "chat_empty_stop",
    "chat_empty_length",
    "chat_empty_tool_calls",
    "chat_empty_invalid_tool_call",
    "chat_empty_filtered",
    "chat_empty_recitation",
    "chat_empty_unknown",
    "gemini_no_image",
    "gemini_stop_without_image",
    "gemini_max_tokens",
    "gemini_image_other",
    "gemini_safety",
    "gemini_prohibited_content",
    "gemini_recitation",
    "gemini_content_filter",
    "gemini_prompt_blocked",
    "gemini_missing_image_unknown",
    "gemini_invalid_usage",
] as const;

/**
 * OpenAI's documented Responses failure codes, plus Azure's `cyber_policy`.
 * Only these exact values are recorded: any other provider code could echo the
 * request. The two Infra Watch endpoints list them too.
 */
export const RESPONSE_ERROR_CODES = [
    "server_error",
    "rate_limit_exceeded",
    "invalid_prompt",
    "data_residency_mismatch",
    "bio_policy",
    "cyber_policy",
    "misalignment_policy_violation",
    "vector_store_timeout",
    "invalid_image",
    "invalid_image_format",
    "invalid_base64_image",
    "invalid_image_url",
    "image_too_large",
    "image_too_small",
    "image_parse_error",
    "image_content_policy_violation",
    "invalid_image_mode",
    "image_file_too_large",
    "unsupported_image_media_type",
    "empty_image_file",
    "failed_to_download_image",
    "image_file_not_found",
];

/** The documented code in a provider error body, parsed or raw. */
export function responseErrorCode(body: unknown): string | undefined {
    if (typeof body === "string") {
        try {
            body = JSON.parse(body);
        } catch {
            return undefined;
        }
    }
    const error = (body as { error?: unknown } | null | undefined)?.error;
    const code = ((error ?? body) as { code?: unknown } | null | undefined)
        ?.code;
    return RESPONSE_ERROR_CODES.find((known) => known === code);
}

type UpstreamErrorOptions = {
    diagnostic?: (typeof UPSTREAM_DIAGNOSTICS)[number];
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
     * The provider response `billedUsage` came from, for billing rules that
     * read its reported charge (such as Vercel's `usage.cost`).
     */
    billedOutput?: unknown;
    /** The provider's pricing facts for `billedUsage`, such as the resolution it rendered. */
    billedPricingInput?: PricingInput;
    /**
     * Usage the provider charged for a result we then lost. Recorded as our
     * cost at `billedPricingInput`, never charged to the customer.
     */
    absorbedUsage?: Usage;
};

/** Public HTTP failure plus original provider diagnostics. Bodies are not redacted or truncated. */
export class UpstreamError extends HTTPException {
    public override readonly name: string = "UpstreamError";
    public readonly diagnostic?: UpstreamErrorOptions["diagnostic"];
    public readonly requestUrl?: URL;
    public readonly requestBody?: unknown;
    public readonly upstreamStatus?: number;
    public readonly responseBody?: string;
    public readonly upstreamHeaders?: UpstreamHeaders;
    public readonly errorCode?: OverrideErrorCode;
    public readonly billedUsage?: Usage;
    public readonly billedOutput?: unknown;
    public readonly billedPricingInput?: PricingInput;
    public readonly absorbedUsage?: Usage;

    constructor(status: ContentfulStatusCode, options?: UpstreamErrorOptions) {
        super(status, options);
        this.diagnostic = options?.diagnostic;
        this.requestUrl = options?.requestUrl;
        this.requestBody = options?.requestBody;
        this.upstreamStatus = options?.upstreamStatus;
        this.responseBody = options?.responseBody;
        this.upstreamHeaders = options?.upstreamHeaders;
        this.errorCode = options?.errorCode;
        this.billedUsage = options?.billedUsage;
        this.billedOutput = options?.billedOutput;
        this.billedPricingInput = options?.billedPricingInput;
        this.absorbedUsage = options?.absorbedUsage;
    }

    /** Keep the provider status for diagnostics and retries; expose gateway failures as 5xx. */
    static fromProvider(status: number, options: UpstreamErrorOptions) {
        return new UpstreamError(remapUpstreamStatus(status), {
            ...options,
            upstreamStatus: status,
        });
    }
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

const MAX_UPSTREAM_ERROR_BODY_BYTES = 64 * 1024;

/**
 * The provider's own ID for one call (Azure: `apim-request-id`), as its support
 * and abuse notices quote it. Capped: the value is third-party input.
 */
export function upstreamRequestId(
    headers: Headers | UpstreamHeaders | undefined,
): string | undefined {
    // Collected headers are keyed by the lowercase names Headers yields.
    const get = (name: string) =>
        headers instanceof Headers ? headers.get(name) : headers?.[name];
    return (get("apim-request-id") ?? get("x-request-id"))?.slice(0, 128);
}

/**
 * Carries that ID from a handler that only returns a Response to tracking,
 * which removes it before the response leaves.
 */
export const UPSTREAM_REQUEST_ID_HEADER = "x-upstream-request-id";

export function upstreamRequestIdHeader(
    headers: Headers,
): Record<string, string> {
    const id = upstreamRequestId(headers);
    return id ? { [UPSTREAM_REQUEST_ID_HEADER]: id } : {};
}

/** `billedUsage` is what the provider already charged for this request, if anything. */
export async function ensureUpstreamOk(
    response: Response,
    requestUrl: string | URL,
    billedUsage?: Usage,
): Promise<Response> {
    if (response.ok) return response;
    let responseBody: string | undefined;
    let cause: unknown;
    let oversized = false;
    try {
        responseBody = await readResponseText(
            response,
            MAX_UPSTREAM_ERROR_BODY_BYTES,
            () => {
                oversized = true;
                return new Error("upstream error body is too large");
            },
        );
    } catch (error) {
        // A body over the cap is a diagnostic limitation, not the cause of
        // the upstream failure; leave cause undefined so the status-based
        // message is used instead of exposing the size guard.
        if (!oversized) cause = error;
    } finally {
        await response.body?.cancel().catch(() => undefined);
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
        billedUsage,
    });
}

export function extractUpstreamMessage(body: string): string {
    try {
        const parsed = JSON.parse(body);
        const extracted =
            parsed?.details?.error?.message ||
            parsed?.error?.message ||
            parsed?.message ||
            (typeof parsed?.error === "string" ? parsed.error : null) ||
            detailMessage(parsed?.detail);
        if (typeof extracted === "string" && extracted) return extracted;
    } catch {
        // Not JSON — fall through to raw body
    }
    return body;
}

/** FastAPI bodies: `{"detail": "..."}` or `{"detail": [{"loc": [...], "msg": "..."}]}`. */
function detailMessage(detail: unknown): string | undefined {
    if (typeof detail === "string") return detail;
    if (!Array.isArray(detail)) return undefined;
    const messages = detail.flatMap((item) => {
        if (typeof item?.msg !== "string") return [];
        // Only the leading "body" is FastAPI's marker; a field may be named "body".
        const field = Array.isArray(item.loc)
            ? (item.loc[0] === "body" ? item.loc.slice(1) : item.loc).join(".")
            : "";
        return [field ? `${field}: ${item.msg}` : item.msg];
    });
    return messages.join("; ") || undefined;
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
    503: ["provider_rate_limit", "safety_check_unavailable"],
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

// Drizzle/D1 errors embed the failing SQL text and its bound parameters, which
// include stored API key hashes. Keep both out of responses and telemetry.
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
        if (
            err.errorCode === "provider_rate_limit" ||
            (status === 429 && err.upstreamHeaders?.["retry-after"])
        ) {
            const retryAfter = providerRetryAfter(err);
            if (retryAfter) c.header("Retry-After", retryAfter);
        }
        return c.json(
            createUpstreamErrorResponse(
                err,
                status,
                timestamp,
                c.var.skippedPaidFallback,
            ),
            status,
        );
    }

    if (err instanceof HTTPException) {
        const status = err.status;
        if (status >= 500)
            await emitServerError(c, err, status, timestamp, log);
        if (err instanceof PaymentRequiredError && err.retryAfter) {
            c.header("Retry-After", String(err.retryAfter));
        }
        return c.json(
            createErrorResponse(err, status, timestamp, {
                skipped: c.var.skippedPaidFallback,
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
        return c.json(createErrorResponse(err, status, timestamp), status);
    }

    if (err instanceof ValidationError) {
        const status = 400;
        const response = createValidationErrorResponse(err, status, timestamp);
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
        skipped,
    }: {
        details?: Record<string, unknown>;
        code?: OverrideErrorCode;
        fixUrl?: string;
        message?: string;
        skipped?: PaymentRequiredError;
    } = {},
): ErrorResponse {
    const reason = message ?? publicErrorMessage(error, status);
    const link = fixUrl ?? skipped?.fixUrl;
    return {
        success: false,
        error: {
            message: skipped ? `${reason} ${skipped.message}` : reason,
            code: code ?? getErrorCode(status),
            timestamp,
            ...(details && { details }),
            ...(link && { fixUrl: link }),
        },
        status,
    };
}

// Database errors can include SQL and bound parameters such as key hashes.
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
// Callers get the default message.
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
    skipped?: PaymentRequiredError,
): ErrorResponse {
    return createErrorResponse(error, status, timestamp, {
        skipped,
        details: {
            name: error.name,
            upstreamStatus: error.upstreamStatus,
            upstreamHost: error.requestUrl?.hostname,
            upstreamBody: error.responseBody,
        },
        code: error.errorCode,
        message:
            error.errorCode === "context_length_exceeded"
                ? "The input exceeds the model’s context window. Shorten it before retrying."
                : error.errorCode === "provider_rate_limit"
                  ? "The model provider is temporarily rate limited. Space out requests and retry with backoff."
                  : // Provider wording varies and can name a parameter the caller never sent.
                    error.errorCode === "output_token_limit_exceeded" &&
                      error.upstreamStatus !== undefined
                    ? "The output token limit is too low for this model. Increase the output token limit before retrying."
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

/** Azure's resource-wide block mentions content policy even for valid prompts. */
export function isAccountLevelBlock(
    message: string | null | undefined,
): boolean {
    return (
        message
            ?.toLowerCase()
            .includes("your resource has been temporarily blocked") ?? false
    );
}

/** Inspect error fields, not echoed prompts or inputs; keep the public body untouched. */
export function providerErrorText(
    body: string | null | undefined,
): string | undefined {
    if (!body) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return body;
    }
    function messages(value: unknown): string[] {
        if (typeof value === "string") return [value];
        if (Array.isArray(value)) return value.flatMap(messages);
        if (!value || typeof value !== "object") return [];
        const error = value as Record<string, unknown>;
        return [
            "error",
            "details",
            "detail",
            "message",
            "msg",
            "code",
            "type",
        ].flatMap((key) => messages(error[key]));
    }
    return messages(parsed).join("; ") || undefined;
}

/**
 * OpenRouter's typed error class: `error.metadata.error_type` on Chat, top-level
 * `error_type` on Responses (`response.error_type` when streamed) and
 * `error.error_type` on Messages.
 */
export function providerErrorType(body: unknown): string | undefined {
    if (typeof body === "string") {
        try {
            body = JSON.parse(body);
        } catch {
            return undefined;
        }
    }
    const record = (value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined;
    const top = record(body);
    const error = record(top?.error) ?? top;
    const type =
        top?.error_type ??
        error?.error_type ??
        record(error?.metadata)?.error_type;
    return typeof type === "string" ? type : undefined;
}

/**
 * OpenRouter's typed verdict, which outranks provider wording: true for a
 * declined request, false for an account or permission block. Other types say
 * nothing about content (Gemini's PROHIBITED_CONTENT arrives as invalid_request).
 */
export function typedContentRefusal(body: unknown): boolean | undefined {
    const type = providerErrorType(body);
    if (type === "refusal" || type === "content_policy_violation") return true;
    if (type === "authentication" || type === "permission_denied") return false;
    return undefined;
}

function isGpuQueueFull(body: string | undefined): boolean {
    try {
        return JSON.parse(body ?? "")?.detail === "Queue full";
    } catch {
        return false;
    }
}

/** Provider text for a max_tokens below the route minimum or too small to finish the answer. */
export const OUTPUT_LIMIT_TOO_LOW =
    /max_output_tokens'?: integer below minimum|max_tokens must be at least \d+(?!.*at most)|output token limit of at least|max_tokens or model output limit was reached/i;

// Keep the fixed categories used by infra-watch. Exception text, causes and
// provider diagnostics can contain prompts, credentials or bound SQL params.
export function errorCategory(error: Error): string {
    if (
        error instanceof UpstreamError &&
        error.diagnostic &&
        UPSTREAM_DIAGNOSTICS.includes(error.diagnostic)
    )
        return error.diagnostic;
    const cause = error.cause instanceof Error ? error.cause.message : "";
    const detail = `${error.message} ${cause}`;
    if (
        /D1_ERROR|D1_TYPE_ERROR|Failed query:|Unable to verify balance/i.test(
            detail,
        ) ||
        isD1Overloaded(error)
    ) {
        const kind = d1ErrorKind(error);
        return kind ? `D1_ERROR: ${kind}` : "D1_ERROR";
    }
    if (/^put: .+\(10001\)$/.test(error.message))
        return "put: R2 error (10001)";
    if (/^put: .+\(10043\)$/.test(error.message))
        return "put: R2 error (10043)";
    // The runtime's text when a called Worker, such as Media, is killed as hung.
    if (/had hung and would never generate a response/.test(error.message))
        return "worker_hung";
    if (
        error.message === "Refusing to store empty generated media" ||
        error.message === "Failed to create checkout session" ||
        error.message === "Generation coordination is unavailable" ||
        error.message === "Generation cache is temporarily unavailable"
    )
        return error.message;
    if (error.message === "Better Auth error") return "authentication";
    const upstream = error instanceof UpstreamError ? error : undefined;
    const text = `${detail} ${upstream?.responseBody ?? ""}`;
    const responseBody =
        "responseBody" in error && typeof error.responseBody === "string"
            ? error.responseBody
            : undefined;
    if (
        [error.message, cause, responseBody].some((value) =>
            isAccountLevelBlock(providerErrorText(value)),
        )
    )
        return "provider_account_blocked";
    const typedRefusal = typedContentRefusal(responseBody);
    if (typedRefusal) return "content_filtered";
    // A GPU worker's full queue (FastAPI `{"detail": "Queue full"}`): capacity
    // handed to the next backend, not an outage. Infra Watch excludes exactly
    // this from fallback rescues.
    if (upstream?.upstreamStatus === 503 && isGpuQueueFull(responseBody))
        return "queue_full";
    if (
        // Our own limit: its message offers a credit pack, which is not billing.
        ("errorCode" in error && error.errorCode === "CONCURRENCY_LIMIT") ||
        ("upstreamStatus" in error && error.upstreamStatus === 429) ||
        /rate.?limit|too many requests/i.test(text)
    )
        return "rate_limited";
    if (/quota|insufficient|billing|credit/i.test(text))
        return "quota_or_billing";
    if (
        typedRefusal === undefined &&
        /content.?filter|safety|moderation|policy/i.test(text)
    )
        return "content_filtered";
    if (
        upstream?.upstreamStatus === 401 ||
        upstream?.upstreamStatus === 403 ||
        /unauthori|forbidden|api.?key|authenticat/i.test(text)
    )
        return "authentication";
    // Caller input that a provider rejects with a 4xx, or Gen's own pre-send
    // 400 (no upstream status). Read only provider error fields, which unlike
    // the raw body do not echo the prompt.
    const upstreamStatus =
        "upstreamStatus" in error && typeof error.upstreamStatus === "number"
            ? error.upstreamStatus
            : undefined;
    const callerRejection =
        upstreamStatus === undefined
            ? upstream?.status === 400
            : upstreamStatus >= 400 && upstreamStatus < 500;
    if (callerRejection) {
        const providerText = [error.message, cause, responseBody]
            .map(providerErrorText)
            .join(" ");
        if (OUTPUT_LIMIT_TOO_LOW.test(providerText))
            return "output_limit_too_low";
        if (/unsupported (parameter|value)/i.test(providerText))
            return "unsupported_parameter";
    }
    if (/time.?out|timed out|deadline/i.test(text)) return "timeout";
    if (/overload|capacity|unavailable/i.test(text)) return "overloaded";
    if (/network|connection|socket|fetch failed|econn/i.test(text))
        return "network";
    if (/not configured|endpoint|config/i.test(text)) return "config";
    return (
        responseErrorCode(
            responseBody ?? (error as { details?: unknown }).details,
        ) ?? (upstream ? "upstream_error" : "other")
    );
}

export async function reportServerError<TEnv extends ErrorHandlerEnv>(
    c: Context<TEnv>,
    error: Error,
    status: number,
): Promise<void> {
    await emitServerError(
        c,
        error,
        status,
        new Date().toISOString(),
        getLogger(["hono"]),
    );
}

async function emitServerError<TEnv extends ErrorHandlerEnv>(
    c: Context<TEnv>,
    error: Error,
    status: number,
    timestamp: string,
    log: Logger,
): Promise<void> {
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
    const upstream = error instanceof UpstreamError ? error : undefined;
    const event: TinybirdErrorEvent = {
        timestamp,
        kind: "server_error",
        severity: "error",
        request_id: c.get("requestId"),
        environment: c.env.ENVIRONMENT,
        route_path: getRoutePath(c),
        method: c.req.method,
        status,
        duration_ms:
            vars.requestStartedAt === undefined
                ? undefined
                : Date.now() - vars.requestStartedAt,
        error_code:
            upstream?.errorCode === "safety_check_unavailable"
                ? upstream.errorCode
                : getErrorCode(status),
        error_class: upstream
            ? "UpstreamError"
            : error instanceof APIError
              ? "APIError"
              : "Error",
        message: errorCategory(error),
        upstream_host: upstream?.requestUrl?.hostname,
        upstream_status: upstream?.upstreamStatus,
        edge_colo: (c.req.raw as Request & { cf?: { colo?: string } }).cf?.colo,
        model_requested: vars.model?.requested,
        resolved_model_requested: vars.model?.resolved,
        user_id: vars.auth?.user?.id,
        user_tier: vars.auth?.user?.tier,
        api_key_id: vars.auth?.apiKey?.id,
    };
    log.error(
        "server_error route={route_path} status={status} class={error_class}",
        event,
    );
    c.executionCtx.waitUntil(
        sendErrorEventToTinybird(
            event,
            getTinybirdDatasourceIngestUrl(
                c.env.TINYBIRD_INGEST_URL,
                "error_event",
            ),
            c.env.TINYBIRD_INGEST_TOKEN,
            log,
        ),
    );
}
