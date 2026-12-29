import {
    OUTPUT_LIMIT_TOO_LOW,
    remapUpstreamStatus,
    typedContentRefusal,
    UpstreamError,
} from "@shared/error.ts";
import { ValidationError } from "@shared/http/validation-error.ts";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
    CONTENT_POLICY_ERROR_CODE,
    CONTENT_POLICY_STATUS,
    isAccountLevelBlock,
    isContentPolicyViolation,
    providerErrorText,
} from "../image/utils/contentModeration.ts";
import type { ServiceError } from "./types.js";
import { isPlainObject } from "./utils/objectCleaners.js";

const REFUSAL_CODES: unknown[] = [
    "content_filter",
    "bio_policy",
    "cyber_policy",
    "misalignment_policy_violation",
    "image_content_policy_violation",
];

// The caller has to change the prompt or image, so a backup would only add a
// second provider charge. A file ID exists only at the provider that holds it.
// Image URL codes are left out: they can be a provider's own download failure.
export const INPUT_ERROR_CODES: unknown[] = [
    "invalid_prompt",
    "invalid_image",
    "invalid_base64_image",
    "image_parse_error",
    "empty_image_file",
    "invalid_image_format",
    "invalid_image_mode",
    "unsupported_image_media_type",
    "image_too_large",
    "image_too_small",
    "image_file_too_large",
    "image_file_not_found",
];

// A provider's own 422 can be input validation, so only a refusal gets the code.
const CONTENT_REFUSAL = {
    status: CONTENT_POLICY_STATUS,
    errorCode: CONTENT_POLICY_ERROR_CODE,
} as const;

// Values a validation error quotes from the request: Pydantic's input_value
// field, and single names such as 'report_nsfw'. A quoted JSON key or value stays.
const QUOTED_INPUT =
    /input_value=[\s\S]*?, input_type=|(?<!['"]\s*:\s*)(['"`])[\w.-]+\1(?!\s*:)/g;

/** The provider's own words, including OpenRouter's nested error.metadata.raw. */
function providerReason(error: unknown, status?: number): string {
    const metadata = isPlainObject(error) ? error.metadata : undefined;
    const raw = isPlainObject(metadata) ? metadata.raw : undefined;
    const reason = [error, raw]
        .map((value) => providerErrorText(serializeDetails(value)))
        .filter(Boolean)
        .join("; ");
    return status === 400 || status === 422
        ? reason.replace(QUOTED_INPUT, "")
        : reason;
}

/** Only inspect the provider's error fields. Other fields may echo caller input. */
export function textProviderRejection(details: unknown, status?: number) {
    const error =
        isPlainObject(details) && "error" in details ? details.error : details;
    const code = isPlainObject(error) ? error.code : undefined;
    const message = isPlainObject(error) ? error.message : error;
    const text = typeof message === "string" ? message : "";
    if (REFUSAL_CODES.includes(code) && !isAccountLevelBlock(text))
        return CONTENT_REFUSAL;
    // OpenRouter types a provider's refusal of the request as a 403, whatever
    // the provider's own status. Its permission and budget 403s use other types.
    const refusal = typedContentRefusal(details);
    // A typed permission or guardrail 403 can quote a filter without being one.
    if (
        refusal ||
        (refusal === undefined &&
            isContentPolicyViolation(providerReason(error, status)))
    )
        return CONTENT_REFUSAL;
    if (INPUT_ERROR_CODES.includes(code)) return { status: 400 } as const;
    if (
        code === "context_length_exceeded" ||
        code === "context_window_exceeded" ||
        /your input exceeds the context window of this model/i.test(text)
    ) {
        return { status: 400, errorCode: "context_length_exceeded" } as const;
    }
    // Only a provider 400: other statuses keep their fallback.
    if (status === 400 && OUTPUT_LIMIT_TOO_LOW.test(text))
        return {
            status: 400,
            errorCode: "output_token_limit_exceeded",
        } as const;
    // A provider's exhausted balance or a single request larger than its TPM
    // allowance cannot be fixed by pacing the same request.
    if (
        code === "insufficient_quota" ||
        /request too large|insufficient[_ ]quota|exceeded your current quota/i.test(
            text,
        )
    )
        return;
    const metadata = isPlainObject(error) ? error.metadata : undefined;
    if (
        code === "rate_limit_exceeded" ||
        ((status === 429 ||
            code === 429 ||
            (isPlainObject(error) && error.status === 429)) &&
            isPlainObject(metadata) &&
            metadata.error_type === "rate_limit_exceeded") ||
        /exceeded token rate limit|too many tokens, please wait before trying again|rate limit reached .+ on (tokens|requests) per min/i.test(
            text,
        )
    ) {
        return { status: 503, errorCode: "provider_rate_limit" } as const;
    }
}

function serializeDetails(details: unknown): string | undefined {
    if (details === undefined || details === null) return undefined;
    return typeof details === "string" ? details : JSON.stringify(details);
}

/** Classify provider errors consistently for HTTP responses and stream metrics. */
export function classifyTextApiError(details: unknown, status: number) {
    const rejection = textProviderRejection(details, status);
    if (rejection) return rejection;
    // Classify the provider's error, not echoed request data beside it.
    const error =
        details && typeof details === "object" && "error" in details
            ? details.error
            : details;
    const serialized = serializeDetails(error) ?? "";
    if (
        /no endpoints found that support (?:image|audio|video) input|multimodal processing failed|(?:image|audio) decode error|invalid or unsupported audio file|failed to load image|cannot identify image file|image URL must be a valid and downloadable URL or look like data:|Tool call id was [^\r\n]* but must be a-z, A-Z, 0-9, with a length of 9\./i.test(
            serialized,
        )
    )
        return { status: 400 };
    return { status: remapUpstreamStatus(status) };
}

export function throwTextError(
    error: ServiceError,
    providerCharge?: Pick<UpstreamError, "billedUsage" | "billedOutput">,
): never {
    // Preserve local refusals and already classified upstream errors, including
    // their status, remedy links, and the type used by text notices, unless a
    // provider charge must be attached to them.
    if (
        error instanceof ValidationError ||
        (error instanceof HTTPException && !providerCharge)
    )
        throw error;
    const status =
        typeof error.status === "number"
            ? error.status
            : typeof error.code === "number"
              ? error.code
              : 500;

    throw new UpstreamError(status as ContentfulStatusCode, {
        message: error.message || "Text generation failed",
        // Propagate only — the code is decided at the throw site.
        errorCode: error.errorCode,
        requestUrl: error.requestUrl,
        upstreamStatus: error.upstreamStatus,
        responseBody:
            error.responseBody ??
            serializeDetails(error.details || error.response?.data),
        upstreamHeaders: error.upstreamHeaders,
        cause: error,
        ...providerCharge,
    });
}
