import { getAuthHeaders } from "./authUtils.js";

const DEFAULT_API_BASE_URL = "https://gen.pollinations.ai";
const configuredApiBaseUrl =
    typeof process !== "undefined"
        ? process.env?.POLLINATIONS_BASE_URL?.trim()
        : undefined;

const API_BASE_URL = (configuredApiBaseUrl || DEFAULT_API_BASE_URL).replace(
    /\/+$/,
    "",
);

export function validateApiBaseUrl() {
    let url;
    try {
        url = new URL(API_BASE_URL);
    } catch {
        throw new Error(
            "Invalid POLLINATIONS_BASE_URL: expected an absolute HTTP(S) URL.",
        );
    }
    if (!["http:", "https:"].includes(url.protocol)) {
        throw new Error(
            "Invalid POLLINATIONS_BASE_URL: expected an absolute HTTP(S) URL.",
        );
    }
    if (url.username || url.password) {
        throw new Error(
            "Invalid POLLINATIONS_BASE_URL: credentials in the URL are not supported.",
        );
    }
    if (url.search || url.hash) {
        throw new Error(
            "Invalid POLLINATIONS_BASE_URL: query strings and fragments are not supported.",
        );
    }
    return API_BASE_URL;
}

function createApiUrl(path) {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    return new URL(`${API_BASE_URL}${normalizedPath}`);
}

/**
 * @param {Array} content - Array of content objects (text, image, etc.)
 * @returns {Object} - MCP response object
 */
export function createMCPResponse(content) {
    return { content };
}

/**
 * @param {string|Object} text - Text content or object to stringify
 * @param {boolean} [stringify=false] - Whether to stringify the text if it's an object
 * @returns {Object} - Text content object
 */
export function createTextContent(text, stringify = false) {
    return {
        type: "text",
        text: stringify ? JSON.stringify(text, null, 2) : text,
    };
}

/**
 * @param {string} path - URL path (will be appended to API_BASE_URL)
 * @param {Object} params - Query parameters
 * @returns {string} - Complete URL
 */
export function buildUrl(path, params = {}) {
    const url = createApiUrl(path);
    Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
            url.searchParams.set(
                key,
                Array.isArray(value) ? value.join("|") : String(value),
            );
        }
    });
    return url.toString();
}

/**
 * @param {string} url - URL to fetch
 * @param {Object} options - Fetch options
 * @returns {Promise<Response>} - Fetch response
 */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
export const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

/**
 * Read a response body as UTF-8 text up to `maxBytes`, cancelling the stream
 * immediately if the limit is exceeded or on error.
 */
export async function readBoundedText(
    response,
    maxBytes,
    label = "Response",
) {
    const contentLength = Number(response.headers?.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel();
        throw new Error(`${label} exceeded maximum size of ${maxBytes} bytes`);
    }
    if (!response.body) {
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > maxBytes) {
            throw new Error(
                `${label} exceeded maximum size of ${maxBytes} bytes`,
            );
        }
        return text;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new Error(
                    `${label} exceeded maximum size of ${maxBytes} bytes`,
                );
            }
            chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return chunks.join("");
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

export async function fetchWithAuth(url, options = {}, context) {
    const headers = {
        ...options.headers,
        ...getAuthHeaders(context),
    };
    const signal =
        options.signal ??
        context?.signal ??
        AbortSignal.timeout(DEFAULT_UPSTREAM_TIMEOUT_MS);
    const redirect = options.redirect ?? "manual";
    const response = await fetch(url, { ...options, headers, redirect, signal });
    if (
        redirect === "manual" &&
        (response.type === "opaqueredirect" ||
            (response.status >= 300 && response.status < 400))
    ) {
        await response.body?.cancel();
        throw new Error(
            `Upstream returned unexpected redirect (HTTP ${response.status})`,
        );
    }
    return response;
}

export async function fetchResponseWithAuth(url, options = {}, context) {
    const response = await fetchWithAuth(url, options, context);
    if (!response.ok) {
        const errorText = await readBoundedText(
            response,
            MAX_ERROR_BODY_BYTES,
            "Error response",
        ).catch(() => "Unknown error");
        throw new Error(parseApiError(response.status, errorText));
    }
    return response;
}

/**
 * @param {string} url - URL to fetch
 * @param {Object} options - Fetch options
 * @returns {Promise<Object>} - Parsed JSON response
 */
export async function fetchJsonWithAuth(url, options = {}, context) {
    const response = await fetchResponseWithAuth(url, options, context);
    const text = await readBoundedText(
        response,
        MAX_JSON_BODY_BYTES,
        "JSON response",
    );
    return JSON.parse(text);
}

/**
 * POST a chat-completion request body to /v1/chat/completions.
 * Strips null/undefined keys, maps errors, and parses the JSON response.
 *
 * @param {Object} body - Request body (null/undefined fields are stripped)
 * @returns {Promise<Object>} - Parsed chat-completion response
 */
export async function postChatCompletion(body, context) {
    const cleanedBody = {};
    for (const [key, value] of Object.entries(body)) {
        if (value !== undefined && value !== null) {
            cleanedBody[key] = value;
        }
    }

    return fetchJsonWithAuth(
        buildUrl("/v1/chat/completions"),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(cleanedBody),
        },
        context,
    );
}

/**
 * @param {Response} response - Media response carrying the stored-file link
 * @returns {Promise<{contentType: string, mediaUrl: string}>} - Content type and existing public URL
 */
export async function readMediaLink(response) {
    const contentType =
        response.headers.get("content-type") || "application/octet-stream";

    const mediaUrl = response.headers
        .get("Link")
        ?.match(/^<([^>]+)>; rel="enclosure"$/)?.[1];
    await response.body?.cancel();
    if (!mediaUrl)
        throw new Error("Media generation returned no public file URL");
    return { contentType, mediaUrl };
}

/**
 * @param {string} url - URL to fetch
 * @param {Object} [options] - Fetch options, such as method and body
 * @param {Object} context - Request context carrying the caller's bearer token
 * @returns {Promise<{contentType: string, mediaUrl: string}>} - Content type and existing public URL
 */
export async function fetchMediaLink(url, options = {}, context) {
    return readMediaLink(await fetchResponseWithAuth(url, options, context));
}

/**
 * Request a media generation. With `preferAsync`, gen answers an uncached
 * request with HTTP 202 and a job instead of holding the connection open. A
 * cached result still comes back as HTTP 200 and is returned as `response`,
 * so the caller reads it without a second request.
 *
 * @param {string} url - Generation URL
 * @param {Object} options - Fetch options, such as method and body
 * @param {Object} context - Request context carrying the caller's bearer token
 * @param {boolean} [preferAsync] - Send `Prefer: respond-async`
 * @returns {Promise<{job?: Object, response?: Response}>}
 */
export async function requestMedia(url, options, context, preferAsync) {
    const response = await fetchResponseWithAuth(
        url,
        preferAsync
            ? {
                  ...options,
                  headers: { ...options.headers, Prefer: "respond-async" },
              }
            : options,
        context,
    );
    if (response.status !== 202) return { response };
    return { job: JSON.parse(await readBoundedText(response, MAX_JSON_BODY_BYTES, "Job response")) };
}

/**
 * @param {number} status - HTTP status code
 * @param {string} errorText - Raw error text from response
 * @returns {string} - User-friendly error message
 */
export function parseApiError(status, errorText) {
    let parsed = null;
    try {
        parsed = JSON.parse(errorText);
    } catch {}
    const gatewayMessage =
        parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    const rawMessage = gatewayMessage ?? errorText;
    const errorMessage =
        typeof rawMessage === "string"
            ? rawMessage
            : JSON.stringify(rawMessage);
    // Gateway failures can also have an HTML response from an intermediary.
    const jsonMessage =
        typeof gatewayMessage === "string" && gatewayMessage.trim()
            ? gatewayMessage
            : undefined;
    switch (status) {
        case 400:
            if (
                errorMessage.toLowerCase().includes("content moderation") ||
                errorMessage.toLowerCase().includes("safety") ||
                errorMessage.toLowerCase().includes("blocked")
            ) {
                return `Content blocked by safety filters. Try rephrasing your prompt or disable 'safe' mode if appropriate.`;
            }
            if (errorMessage.toLowerCase().includes("invalid model")) {
                return `Invalid model specified. Use listModels to see available options.`;
            }
            return `Bad request: ${errorMessage}`;
        case 401:
            return (
                errorMessage ||
                "Authentication failed. Send a valid API key as an Authorization bearer token. Get your key at https://enter.pollinations.ai/keys"
            );
        case 402:
            return errorMessage || "Check the account balance and key budget.";
        case 403:
            return (
                errorMessage ||
                "Access forbidden. Your API key may not have permission for this operation."
            );
        case 404:
            return (
                jsonMessage ??
                "Resource not found. The requested endpoint or model may not exist."
            );
        case 429:
            return (
                errorMessage || "Rate limited. You're making too many requests."
            );
        case 500:
            return `Server error: ${errorMessage}. Please try again later.`;
        case 502:
        case 503:
        case 504:
            return (
                jsonMessage ??
                "Service temporarily unavailable. Please try again in a few moments."
            );
        default:
            return `Request failed (${status}): ${errorMessage}`;
    }
}
